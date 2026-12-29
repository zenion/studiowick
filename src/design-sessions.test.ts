import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { database } from '../scripts/database.ts'
import {
  identify,
  manifestSchema,
  mergeTranscript,
  parts,
  summarize,
  timedSegments,
  webVtt,
} from './session-core.ts'
import { sessionAccess, registerSession } from './design-sessions.ts'
import { sessionQueue, type SessionJob } from './session-queue.ts'
import { purgeFiles } from './session-cleanup.ts'
import { route } from './router.ts'
import type { Env } from './shared.ts'
import { isSessionLink, type SessionDetail } from './session-types.ts'

const chunk = (speaker: number, i: number) => ({
  key: 'chunks/' + speaker + '/' + i + '.flac',
  startMs: 120000 * i,
  durationMs: 120000,
})
const original = manifestSchema.parse({
  version: 1,
  id: 'trial',
  recordedAt: '2026-12-16T00:00:00Z',
  title: 'Trial',
  durationMs: 240000,
  speakers: [
    { name: 'renamed', discordId: '123', source: 'source/0.flac', chunks: [chunk(0, 0), chunk(0, 1)] },
    { name: 'Guest', discordId: '456', source: 'source/1.flac', chunks: [chunk(1, 0)] },
  ],
})
const links = { '123': { name: 'Member', login: 'team', id: '55' } }
const base = 'design-sessions/trial/'
const event = (path: string) => ({ action: 'PutObject', object: { key: base + path } })
const speech = { text: 'A & B < 3', segments: [{ start: 1, end: 3, text: 'A & B < 3' }] }

test('Speaker links use the numerical Discord IDs and cannot be claimed by guest handles', () => {
  const source = structuredClone(original)
  source.speakers[1].name = 'Member'
  const m = identify(source, links)
  assert.equal(m.speakers[0].githubId, '55')
  assert.equal(m.speakers[1].githubId, undefined)
  assert.equal(m.speakers[1].name, 'Member (guest 1)')
  assert.throws(() =>
    manifestSchema.parse({ ...source, speakers: [{ ...source.speakers[0], source: '../secret' }] }),
  )
  source.speakers[0].chunks[1].startMs = 10
  assert.throws(() => manifestSchema.parse(source))
})

test('short word cues preserve silence, overlap, order and escaped VTT text', () => {
  const s = timedSegments({
    text: 'Hello world',
    segments: [
      {
        start: 1,
        end: 8,
        text: 'Hello world',
        words: [
          { word: ' Hello', start: 1, end: 1.4 },
          { word: ' world', start: 7, end: 8 },
        ],
      },
    ],
  })
  assert.equal(s.length, 2)
  assert.throws(() => timedSegments({ text: 'speech' }))
  assert.deepEqual(timedSegments({ text: '' }), [])
  assert.throws(() => timedSegments(speech, 500))
  const m = identify(original, links)
  const cues = mergeTranscript(
    m,
    new Map([
      [chunk(0, 1).key, s],
      [chunk(1, 0).key, timedSegments(speech)],
      [chunk(0, 0).key, s],
    ]),
  )
  assert.deepEqual(
    cues.map((c) => c.startMs),
    [1000, 1000, 7000, 121000, 127000],
  )
  assert.match(webVtt(cues), /s0p1c1\n00:02:07\.000 --> 00:02:08\.000\n<v Member>world<\/v>/)
  assert.match(webVtt(cues), /<v Guest>A &amp; B &lt; 3<\/v>/)
  assert.throws(() => mergeTranscript(m, new Map()))
})

function setup(t: { after(fn: () => void): void }) {
  const DB = database()
  t.after(() => DB.close())
  const storage = new Map<string, string>([
    [base + 'manifest.json', JSON.stringify(original)],
    [base + 'audio.m4a', '123456789'],
  ])
  for (const p of parts(original)) storage.set(base + p.key, 'flac')
  const queue: SessionJob[] = []
  let calls = 0
  const env = {
    DB,
    ORIGIN: 'http://localhost',
    OWNER_ID: 'local',
    LOCAL_DOCS: {},
    SESSION_IDENTITIES: JSON.stringify(links),
    SESSION_SUMMARIES: '1',
    SESSION_QUEUE: {
      send: async (body: SessionJob) => {
        queue.push(body)
      },
      sendBatch: async (messages: { body: SessionJob }[]) => queue.push(...messages.map((m) => m.body)),
    },
    SESSION_BUCKET: {
      async list({ prefix, limit = 1000 }: { prefix: string; limit?: number }) {
        const keys = [...storage.keys()].filter((key) => key.startsWith(prefix)).sort()
        return { objects: keys.slice(0, limit).map((key) => ({ key })), truncated: keys.length > limit }
      },
      async delete(keys: string | string[]) {
        for (const key of [keys].flat()) storage.delete(key)
      },
      async head(key: string) {
        return storage.has(key) ? { size: storage.get(key)!.length } : null
      },
      async get(key: string, opts?: { range: { offset: number; length: number } }) {
        const value = storage.get(key)
        if (value === undefined) return null
        const r = opts?.range
        return Object.assign(new Response(r ? value.slice(r.offset, r.offset + r.length) : value), {
          size: value.length,
          etag: value,
        })
      },
      async put(key: string, data: string, opts: { onlyIf?: unknown }) {
        if (opts?.onlyIf && typeof opts.onlyIf === 'object' && 'etagMatches' in opts.onlyIf) {
          if (opts.onlyIf.etagMatches !== storage.get(key)) return null
        } else if (opts?.onlyIf && storage.has(key)) return null
        storage.set(key, data)
        return {}
      },
    },
    AI: {
      async run() {
        calls++
        return speech
      },
    },
  } as unknown as Env
  async function deliver(body: unknown) {
    let ack = false
    await sessionQueue(
      {
        messages: [
          {
            body,
            attempts: 1,
            ack() {
              ack = true
            },
            retry() {},
          },
        ],
      } as unknown as MessageBatch,
      env,
    )
    assert.equal(ack, true)
  }
  const send = (path: string, opts?: RequestInit) =>
    route(new Request(env.ORIGIN + '/api/design-sessions' + path, opts), env)
  async function detail() {
    const response = await send('/trial')
    assert.equal(response.status, 200)
    return response.json<SessionDetail>()
  }
  return { deliver, send, detail, queue, storage, env, calls: () => calls }
}

test('R2 events and duplicate queue deliveries produce one ordered transcript, never expose private bucket paths', async (t) => {
  const { env, deliver, send, detail, queue, storage, calls } = setup(t)
  await deliver(event('chunks/1/0.flac'))
  await deliver(event('transcript.vtt'))
  await deliver(event('manifest.json'))
  assert.equal(queue.length, 3)
  const jobs = queue.splice(0).reverse()
  await deliver(jobs[0])
  await deliver(jobs[0])
  assert.equal(calls(), 1)
  await deliver(jobs[1])
  await deliver(jobs[2])
  assert.equal(queue[0].step, 'assemble')
  await deliver(queue.shift())
  assert.equal(calls(), 3)
  await deliver(event('manifest.json'))
  assert.equal(queue.length, 0)
  assert.equal((await send('')).status, 401)
  await env.DB.prepare("INSERT INTO members(id,login,role) VALUES ('local','test','owner')").run()
  const page = await detail()
  assert.equal(page.status, 'transcribed')
  assert.equal(page.completed, 3)
  assert.equal(page.participants?.[0]?.githubLogin, 'team')
  assert.ok(!JSON.stringify(page).includes('discordId'))
  assert.equal(page.cues[2].startMs, 121000)
  assert.equal((await send('/trial/source/0.flac')).status, 404)
  assert.match(await (await send('/trial/transcript.vtt')).text(), /WEBVTT/)
  const r = await send('/trial/audio', { headers: { Range: 'bytes=2-4' } })
  assert.equal(r.status, 206)
  assert.equal(r.headers.get('content-range'), 'bytes 2-4/9')
  assert.equal(r.headers.get('cache-control'), 'private, no-store')
  assert.equal(await r.text(), '345')
  assert.equal(await (await send('/trial/audio', { headers: { Range: 'bytes=-2' } })).text(), '89')
  assert.equal((await send('/trial/audio', { headers: { Range: 'bytes=9-10' } })).status, 416)
  assert.equal((await send('/trial/audio', { method: 'HEAD' })).headers.get('content-length'), '9')
  storage.set(base + 'summary.json', JSON.stringify([{ id: 'item-1' }]))
  const save = (itemId: string, origin = env.ORIGIN) =>
    send('/trial/review', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ itemId, note: 'test', selected: true }),
    })
  assert.equal((await save('item-1', 'https://other.example')).status, 403)
  assert.equal((await save('item-2')).status, 404)
  assert.equal((await save('item-1')).status, 200)
  assert.deepEqual((await detail()).reviews['item-1'], {
    selected: true,
    note: 'test',
  })
  await env.DB.prepare("UPDATE members SET role='contributor' WHERE id='local'").run()
  assert.equal((await send('/trial/audio')).status, 404)
  // Speaker attribution is never an access grant.
  assert.equal(sessionAccess(env, { role: 'contributor', login: 'team', id: '55' }), false)
  env.SESSION_REVIEWERS = '55'
  assert.equal(sessionAccess(env, { role: 'contributor', login: 'team', id: '55' }), true)
  assert.equal(sessionAccess(env, { role: 'viewer', login: 'team', id: '55' }), false)
  await registerSession(env.DB, identify(original, {}))
})

const example = {
  summary: {
    overview: 'The team compared two layouts.',
    sections: [
      {
        category: 'Layout',
        title: 'Menu',
        takeaway: 'Test a compact menu.',
        body: 'A compact menu.\n\nThe cost is still open.  ',
        cueIds: ['s0p0c0'],
      },
    ],
  },
  items: [
    {
      title: 'Try a horizontal menu',
      area: 'Layout',
      kind: 'Action',
      detail: 'Compare both layouts.',
      cueIds: ['s0p0c0'],
    },
  ],
}

test('publishing a completed session preserves raw review bytes and skips all inference on delivery and retries', async (t) => {
  const { env, deliver, send, detail, queue, storage, calls } = setup(t)
  env.OPENAI_API_KEY = 'simulation'
  await env.DB.prepare("INSERT INTO members(id,login,role) VALUES ('local','test','owner')").run()
  storage.set(base + 'whisper/0/0.json', JSON.stringify(speech))
  await deliver(event('chunks/0/0.flac'))
  assert.equal((await send('/trial')).status, 404)
  const transcript = [{ id: 's0p0c0', speaker: 'Member', text: 'Original.', startMs: 50, endMs: 500 }]
  const items = [{ ...example.items[0], id: 'item-78' }]
  const narrative = { ...example.summary, origin: 'manual' }
  storage.set(base + 'transcript.json', JSON.stringify(transcript))
  storage.set(base + 'transcript.vtt', 'WEBVTT\n')
  storage.set(base + 'summary.json', JSON.stringify(items, null, 2))
  storage.set(base + 'narrative.json', JSON.stringify(narrative))
  await deliver(event('manifest.json'))
  await deliver(event('manifest.json'))
  await deliver({ id: 'trial', step: 'start' })
  const page = await detail()
  assert.equal(page.status, 'ready')
  assert.equal(page.completed, page.total)
  assert.deepEqual(page.cues, transcript)
  assert.deepEqual(page.items, items)
  assert.deepEqual(page.summary, narrative)
  assert.equal(await (await send('/trial/summary.json')).text(), JSON.stringify(items, null, 2))
  assert.equal(queue.length, 0)
  assert.equal(calls(), 0)
})

async function ready(t: TestContext) {
  const fixture = setup(t)
  const { deliver, queue, env, send } = fixture
  await deliver(event('manifest.json'))
  while (queue.length) await deliver(queue.shift())
  await env.DB.prepare("INSERT INTO members(id,login,role) VALUES ('local','test','owner')").run()
  const save = (itemId: string) =>
    send('/trial/review', {
      method: 'POST',
      headers: { Origin: env.ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ itemId, selected: true, note: 'private note' }),
    })
  return { ...fixture, save }
}

test('legacy arrays preserve review IDs, notes and source bytes with an optional manual narrative', async (t) => {
  const { storage, send, save, detail } = await ready(t)
  assert.equal((await send('/trial/summary.json')).status, 404)
  assert.equal((await detail()).summary, undefined)
  const items = [{ ...example.items[0], id: 'item-82', title: 'A café on the cover' }]
  const raw = JSON.stringify(items, null, 2) + '\r\n'
  storage.set(base + 'summary.json', raw)
  assert.equal((await save('item-82')).status, 200)
  assert.equal((await save('item-1')).status, 404)
  assert.equal((await detail()).summary, undefined)
  const summary = { ...example.summary, origin: 'manual' }
  storage.set(base + 'narrative.json', JSON.stringify(summary))
  const reviewed = await detail()
  assert.deepEqual(reviewed.items, items)
  assert.deepEqual(reviewed.summary, summary)
  assert.deepEqual(reviewed.reviews, { 'item-82': { selected: true, note: 'private note' } })
  assert.equal(await (await send('/trial/summary.json')).text(), raw)
  for (const bad of [
    '{',
    JSON.stringify({ ...summary, discordId: '123' }),
    JSON.stringify({ ...summary, sections: [{ ...summary.sections[0], cueIds: ['absent'] }] }),
  ]) {
    storage.set(base + 'narrative.json', bad)
    const page = await detail()
    assert.equal(page.summary, undefined)
    assert.deepEqual(page.items, items)
    assert.deepEqual(page.reviews, reviewed.reviews)
  }
})

test('an approved replacement switches text, downloads and review IDs together without reusing notes', async (t) => {
  const { storage, detail, send, save } = await ready(t)
  const old = [{ ...example.items[0], id: 'item-1' }]
  storage.set(base + 'summary.json', JSON.stringify(old))
  assert.equal((await save('item-1')).status, 200)
  const version = {
    summary: { ...example.summary, origin: 'generated' },
    items: [{ ...example.items[0], id: 'generated-1', title: 'Fresh recommendation' }],
  }
  const bytes = JSON.stringify(version, null, 2) + '\n'
  storage.set(base + 'generated.json', bytes)
  assert.deepEqual((await detail()).items, old)
  assert.equal((await save('generated-1')).status, 404)
  for (const path of ['generated.json', 'generated-response.json', 'generated-approved.json'])
    assert.equal((await send('/trial/' + path)).status, 404)
  storage.set(base + 'generated-approved.json', '{"version":1}')
  assert.deepEqual((await detail()).items, version.items)
  assert.deepEqual((await detail()).summary, version.summary)
  assert.deepEqual((await detail()).reviews, {})
  assert.equal((await save('item-1')).status, 404)
  assert.equal((await save('generated-1')).status, 200)
  assert.deepEqual((await detail()).reviews, { 'generated-1': { selected: true, note: 'private note' } })
  assert.equal(await (await send('/trial/summary.json')).text(), bytes)
  assert.equal(storage.get(base + 'summary.json'), JSON.stringify(old))
})

test('downloads are allowlisted, private, ready-only and byte-for-byte original', async (t) => {
  const { env, send, storage } = setup(t)
  await registerSession(env.DB, identify(original, links))
  const files = ['summary.json', 'transcript.json']
  for (const name of files) {
    storage.set(base + name, name === 'summary.json' ? '[ ]\r\n' : '  [ ]\n')
    assert.equal((await send('/trial/' + name)).status, 401)
  }
  await env.DB.prepare("INSERT INTO members(id,login,role) VALUES ('local','test','owner')").run()
  for (const name of files) assert.equal((await send('/trial/' + name)).status, 404)
  await env.DB.prepare("UPDATE design_sessions SET status='ready' WHERE id='trial'").run()
  for (const name of files) {
    const response = await send('/trial/' + name)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.match(response.headers.get('content-type')!, /^application\/json/)
    assert.equal(response.headers.get('content-disposition'), 'attachment; filename="trial-' + name + '"')
    assert.equal(await response.text(), storage.get(base + name))
  }
  for (const key of ['manifest.json', 'whisper/0/0.json', 'narrative.json', 'summary.json/other']) {
    storage.set(base + key, '{"discordId":"123","githubId":"55"}')
    assert.equal((await send('/trial/' + key)).status, 404)
  }
  await env.DB.prepare("UPDATE members SET role='contributor' WHERE id='local'").run()
  for (const name of files) assert.equal((await send('/trial/' + name)).status, 404)
})

function stubSummary(t: TestContext, draft: unknown, inspect?: (instructions: string) => void) {
  const originalFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = originalFetch
  })
  let calls = 0
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    calls++
    const request = JSON.parse(init.body as string)
    inspect?.(request.instructions)
    assert.equal(request.store, false)
    assert.equal(request.text.format.strict, true)
    assert.deepEqual(request.text.format.schema.required, ['summary', 'items'])
    assert.deepEqual(Object.keys(JSON.parse(request.input)[0]).sort(), ['id', 'speaker', 'text'])
    return Response.json({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: JSON.stringify(draft) }] }],
    })
  }) as typeof fetch
  return () => calls
}

test('Summary parsing rejects missing or invented citations in both narrative and review items', async (t) => {
  const draft = structuredClone(example)
  const calls = stubSummary(t, draft)
  assert.equal(await summarize([], 'test'), undefined)
  assert.equal(calls(), 0)
  for (const part of [draft.summary.sections[0], draft.items[0]]) {
    for (const bad of [[], ['s0p0c0', 'no-such-cue']]) {
      part.cueIds = bad
      await assert.rejects(
        () => summarize([{ id: 's0p0c0', text: 'example', speaker: 'guest', startMs: 0, endMs: 1000 }], 'test'),
        /unknown cue/,
      )
    }
    part.cueIds = ['s0p0c0']
  }
})

test('The summary queue stores a single cited narrative and review with stable IDs across redelivery', async (t) => {
  const { env, storage, save, send, deliver, detail } = await ready(t)
  const calls = stubSummary(t, example)
  env.OPENAI_API_KEY = 'simulated'
  const job = { step: 'summarize', id: 'trial' }
  await Promise.all([deliver(job), deliver(job)])
  const raw = storage.get(base + 'summary.json')!
  const summary = { ...example.summary, origin: 'generated' }
  const items = [{ ...example.items[0], id: 'item-1' }]
  assert.deepEqual(JSON.parse(raw), { summary, items })
  assert.equal(storage.has(base + 'narrative.json'), false)
  assert.equal((await save('item-1')).status, 200)
  await deliver(job)
  assert.equal(calls(), 1)
  assert.equal(await (await send('/trial/summary.json')).text(), raw)
  const page = await detail()
  assert.deepEqual(page.summary, summary)
  assert.deepEqual(page.items, items)
  assert.equal(page.reviews['item-1'].note, 'private note')
})

test('recorder control is opt-in and requires a hosted owner web session, even for status', async (t) => {
  const { env, send } = setup(t)
  let calls = 0
  const binding: NonNullable<Env['RECORDER']> = {
    async fetch() {
      calls++
      return Response.json({ state: 'ready' })
    },
  }
  env.RECORDER = binding
  await env.DB.prepare("INSERT INTO members(id,login,role) VALUES ('local','local','owner')").run()
  assert.equal((await send('/recorder/status')).status, 404)
  assert.equal((await send('/recorder/wake', { method: 'POST', headers: { Origin: env.ORIGIN } })).status, 404)
  assert.equal('recorder' in ((await (await send('')).json()) as object), false)

  delete env.LOCAL_DOCS
  env.ORIGIN = 'https://studio.example'
  env.OWNER_ID = '42'
  env.SESSION_REVIEWERS = '23'
  assert.equal((await send('/recorder/status')).status, 401)
  const signIn = async (id: string, role: string) => {
    await env.DB.prepare('INSERT INTO members(id,login,role) VALUES (?,?,?)')
      .bind(id, 'user' + id, role)
      .run()
    const token = 'test-token-' + id
    const hash = createHash('sha256').update(token).digest('base64url')
    await env.DB.prepare("INSERT INTO sessions(hash,memberId,expires,kind) VALUES (?,?,?,'web')")
      .bind(hash, id, Date.now() + 60000)
      .run()
    return { Cookie: '__Host-studio=' + token, Origin: env.ORIGIN }
  }
  const reviewer = await signIn('23', 'lead')
  const owner = await signIn('42', 'owner')
  const listed = async (headers: HeadersInit) =>
    (await (await send('', { headers })).json()) as { recorder?: boolean }
  assert.equal((await listed(reviewer)).recorder, undefined)
  assert.equal((await send('/recorder/status', { headers: reviewer })).status, 404)
  assert.equal((await send('/recorder/sleep', { headers: reviewer, method: 'POST' })).status, 404)
  delete env.RECORDER
  assert.equal((await listed(owner)).recorder, undefined)
  assert.equal((await send('/recorder/status', { headers: owner })).status, 404)
  env.RECORDER = binding
  assert.equal((await listed(owner)).recorder, true)
  await registerSession(env.DB, { ...original, id: 'recorder' })
  assert.equal((await send('/recorder', { headers: owner })).status, 200)
  assert.equal((await send('/recorder/wake', { headers: owner })).status, 404)
  assert.equal((await send('/recorder/status', { headers: owner, method: 'POST' })).status, 404)
  assert.equal((await send('/recorder/status/more', { headers: owner })).status, 404)
  assert.equal(
    (await send('/recorder/wake', { method: 'POST', headers: { ...owner, Origin: 'https://other.example' } }))
      .status,
    403,
  )
  assert.equal(calls, 0)

  const requests: Request[] = []
  env.RECORDER = {
    async fetch(input, init) {
      const req = new Request(input, init)
      requests.push(req)
      const action = new URL(req.url).pathname
      const state = action === '/status' ? 'ready' : action === '/wake' ? 'starting' : 'recording'
      const status = action === '/status' ? 200 : action === '/wake' ? 202 : 409
      return Response.json(
        { state, discordId: 'private', token: 'secret' },
        { status, headers: { 'Set-Cookie': 'leak=1' } },
      )
    },
  }
  for (const [action, status, state] of [
    ['status', 200, 'ready'],
    ['wake', 202, 'starting'],
    ['sleep', 409, 'recording'],
  ] as const) {
    const method = action === 'status' ? 'GET' : 'POST'
    const result = await send('/recorder/' + action + '?ignored=1', {
      headers: owner,
      method,
      body: method === 'POST' ? 'private' : undefined,
    })
    assert.equal(result.status, status)
    assert.deepEqual(await result.json(), { state })
    assert.equal(result.headers.get('set-cookie'), null)
    assert.equal(result.headers.get('cache-control'), 'private, no-store')
    const sent = requests.at(-1)!
    assert.equal(sent.url, 'https://recorder/' + action)
    assert.equal(sent.method, method)
    assert.equal(sent.redirect, 'manual')
    assert.deepEqual([...sent.headers], [])
    assert.equal(sent.body, null)
  }
  for (const upstream of [Response.json({ state: 'secret' }), new Response('secret', { status: 503 }), null]) {
    env.RECORDER = {
      async fetch() {
        if (!upstream) throw Error('secret')
        return upstream
      },
    }
    const result = await send('/recorder/status', { headers: owner })
    assert.equal(result.status, 502)
    assert.doesNotMatch(await result.text(), /secret/)
  }
})

const regeneration = { id: 'trial', step: 'regenerate' }

test('only explicit regeneration of a ready legacy review can claim one paid request', async (t) => {
  const { env, storage, deliver } = await ready(t)
  env.OPENAI_API_KEY = 'simulation'
  const previous = globalThis.fetch
  t.after(() => {
    globalThis.fetch = previous
  })
  const usage = { input_tokens: 83, output_tokens: 73, total_tokens: 156 }
  const draft = { ...example, items: [...example.items, { ...example.items[0], title: 'Try a vertical menu' }] }
  const text = JSON.stringify(draft, null, 2)
  let calls = 0
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    calls++
    assert.ok(storage.has(base + 'generated-claim.json'))
    assert.equal(init.redirect, 'manual')
    const request = JSON.parse(init.body as string)
    assert.equal(request.store, false)
    assert.equal(request.reasoning.effort, 'medium')
    assert.equal(request.text.format.strict, true)
    assert.doesNotMatch(request.input, /manual notes|item-77/)
    assert.equal(request.stream, true)
    const response = {
      status: 'completed',
      model: 'gpt-5-mini',
      usage,
      output: [{ content: [{ type: 'output_text', text }] }],
    }
    const body =
      'data: {"type":"response.created"}\r\n\r\nevent: response.completed\ndata: ' +
      JSON.stringify({ type: 'response.completed', response }) +
      '\n\n'
    const bytes = new TextEncoder().encode(body)
    return new Response(
      new ReadableStream({
        start(controller) {
          for (let i = 0; i < bytes.length; i += 13) controller.enqueue(bytes.slice(i, i + 13))
          controller.close()
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
    )
  }) as typeof fetch
  await deliver(regeneration)
  storage.set(base + 'summary.json', JSON.stringify(example))
  await deliver(regeneration)
  const legacy = JSON.stringify([{ ...example.items[0], id: 'item-77' }])
  const manual = JSON.stringify({ ...example.summary, origin: 'manual', overview: 'manual notes' })
  storage.set(base + 'summary.json', legacy)
  storage.set(base + 'narrative.json', manual)
  await env.DB.prepare("UPDATE design_sessions SET status='processing' WHERE id='trial'").run()
  await deliver(regeneration)
  await env.DB.prepare("UPDATE design_sessions SET status='ready' WHERE id='trial'").run()
  await deliver(event('manifest.json'))
  await deliver({ id: 'trial', step: 'summarize' })
  assert.equal(calls, 0)
  await Promise.all([deliver(regeneration), deliver(regeneration)])
  await deliver(regeneration)
  assert.equal(calls, 1)
  const raw = JSON.parse(storage.get(base + 'generated-response.json')!)
  assert.equal(raw.text, text)
  assert.deepEqual(raw.usage, usage)
  assert.equal(raw.model, 'gpt-5-mini')
  const review = JSON.parse(storage.get(base + 'generated.json')!)
  assert.deepEqual(review.summary, { ...example.summary, origin: 'generated' })
  assert.deepEqual(
    review.items,
    draft.items.map((item, i) => ({ ...item, id: 'generated-' + (i + 1) })),
  )
  assert.equal(storage.get(base + 'summary.json'), legacy)
  assert.equal(storage.get(base + 'narrative.json'), manual)
  assert.equal(storage.has(base + 'generated-approved.json'), false)
  // A delivery interrupted after saving the response can validate from storage.
  storage.delete(base + 'generated.json')
  await deliver(regeneration)
  assert.deepEqual(JSON.parse(storage.get(base + 'generated.json')!), review)
  assert.equal(calls, 1)
})

test('regeneration retains invalid output for recovery and does not retry after ambiguous errors', async (t) => {
  const previous = globalThis.fetch
  t.after(() => {
    globalThis.fetch = previous
  })
  for (const failure of ['transport_error', 'http_error', 'invalid_review']) {
    const { env, storage, deliver } = await ready(t)
    env.OPENAI_API_KEY = 'simulation'
    storage.set(base + 'summary.json', '[]')
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      if (failure === 'transport_error') throw Error('sensitive provider detail')
      if (failure === 'http_error') return new Response('sensitive provider detail', { status: 429 })
      return Response.json({
        status: 'completed',
        output: [{ content: [{ type: 'output_text', text: 'invalid structured output' }] }],
      })
    }) as typeof fetch
    await deliver(regeneration)
    await deliver(regeneration)
    assert.equal(calls, 1)
    assert.equal(storage.has(base + 'generated.json'), false)
    const error = storage.get(base + 'generated-error.json')!
    const raw = storage.get(base + 'generated-response.json')!
    assert.equal(JSON.parse(error).error, failure)
    assert.doesNotMatch(error + raw, /sensitive provider detail|simulation/)
    if (failure === 'invalid_review') assert.equal(JSON.parse(raw).text, 'invalid structured output')
    const recovery = { ...regeneration, key: 'retry-before-send' }
    await deliver(recovery)
    await deliver(recovery)
    const expected = failure === 'transport_error' ? 2 : 1
    assert.equal(calls, expected)
    storage.delete(base + 'generated-response.json')
    await deliver(regeneration)
    assert.equal(calls, expected)
  }
})

async function managed(t: TestContext, id = 'discord-11111111-1111-4111-b111-111111111111', manifest = original) {
  const { env, queue, storage } = setup(t)
  delete env.LOCAL_DOCS
  const root = 'design-sessions/' + id + '/'
  storage.set(root + 'manifest.json', JSON.stringify({ ...manifest, id }))
  storage.set(root + 'audio.m4a', 'audio')
  for (const part of parts(manifest)) storage.set(root + part.key, 'flac')
  const phases: string[] = []
  const pending: Promise<unknown>[] = []
  env.RECORDER = {
    async fetch(url, init) {
      assert.equal(url, 'https://recorder/progress')
      assert.equal(init?.method, 'POST')
      assert.equal(new Headers(init?.headers).get('content-type'), 'application/json')
      const payload = JSON.parse(init?.body as string)
      assert.deepEqual(payload, { id, phase: payload.phase })
      phases.push(payload.phase)
      return new Response(null, { status: 204 })
    },
  }
  const flush = async () => {
    await Promise.all(pending.splice(0))
  }
  const run = async (job: SessionJob | ReturnType<typeof event>, attempts = 1, fail = false) => {
    let result = ''
    const msg = {
      body: job,
      attempts,
      ack() {
        result = 'ack'
      },
      retry() {
        result = 'retry'
      },
    }
    await sessionQueue({ messages: [msg] } as unknown as MessageBatch, env, { waitUntil: (p) => pending.push(p) })
    assert.equal(result, fail ? 'retry' : 'ack')
  }
  const start: SessionJob = { id, step: 'start' }
  async function erase() {
    await env.DB.prepare('INSERT INTO design_session_deletions(id) VALUES (?)').bind(id).run()
    await purgeFiles(env.SESSION_BUCKET!, id)
    await env.DB.prepare('DELETE FROM design_sessions WHERE id=?').bind(id).run()
  }
  return { id, root, env, queue, storage, phases, flush, run, start, erase }
}

test('deleted sessions discard late uploads and retries without processing or notifying', async (t) => {
  const { id, root, env, storage, phases, run, flush, erase, queue } = await managed(t)
  const manifest = storage.get(root + 'manifest.json')!
  env.OPENAI_API_KEY = 'simulation'
  const generated = stubSummary(t, example)
  const whisper = t.mock.method(env.AI!, 'run')
  await erase()
  for (const key of ['manifest.json', 'chunks/0/0.flac', 'source/0.flac']) {
    storage.set(root + key, key === 'manifest.json' ? manifest : 'flac')
    storage.set(root + 'audio.m4a', 'late mix')
    storage.set('archive/' + root + 'transcript.vtt', 'late copy')
    await run({ action: 'PutObject', object: { key: root + key } }, 4)
    assert.ok(![...storage.keys()].some((name) => name.includes(id)))
  }
  for (const step of ['start', 'transcribe', 'assemble', 'summarize', 'regenerate', 'cleanup'] as const)
    await run({ id, step, key: 'retry-before-send' }, 4)
  await flush()
  assert.deepEqual(queue, [])
  assert.deepEqual(phases, [])
  assert.equal(whisper.mock.callCount(), 0)
  assert.equal(generated(), 0)
  assert.equal(await env.DB.prepare('SELECT * FROM design_sessions WHERE id=?').bind(id).first(), null)
  assert.ok(storage.has(base + 'manifest.json'))
})

test('deleting during transcription or summarization discards the result and suppresses later progress', async (t) => {
  for (const step of ['transcribe', 'summarize']) {
    const { id, env, storage, phases, run, flush, erase, queue, start } = await managed(t)
    env.OPENAI_API_KEY = 'simulation'
    await run(start)
    await flush()
    while (queue[0].step !== step) await run(queue.shift()!)
    await flush()
    const previous = phases.slice()
    if (step === 'transcribe') {
      t.mock.method(env.AI!, 'run', async () => {
        await erase()
        return speech
      })
    } else {
      t.mock.method(globalThis, 'fetch', async () => {
        await erase()
        return Response.json({
          status: 'completed',
          output: [{ content: [{ type: 'output_text', text: JSON.stringify(example) }] }],
        })
      })
    }
    await run(queue.shift()!, 4)
    await flush()
    assert.deepEqual(phases, previous)
    assert.ok(![...storage.keys()].some((key) => key.includes(id)))
    assert.equal(await env.DB.prepare('SELECT * FROM design_parts WHERE sessionId=?').bind(id).first(), null)
  }
})

test('a late R2 write with a lost acknowledgement is purged before the queue acknowledges deletion', async (t) => {
  const { id, env, storage, run, flush, erase, queue, start, phases } = await managed(t)
  await run(start)
  while (queue[0].step !== 'assemble') await run(queue.shift()!)
  await flush()
  t.mock.method(env.SESSION_BUCKET!, 'put', async (key: string) => {
    await erase()
    storage.set(key, 'late data')
    throw Error('Lost acknowledgement')
  })
  await run(queue.shift()!, 4)
  await flush()
  assert.ok(![...storage.keys()].some((key) => key.includes(id)))
  assert.deepEqual(phases, ['processing'])
  assert.deepEqual(queue, [])
})

test('a failed deletion check blocks the summary request before sending and preserves a paid result after sending', async (t) => {
  const { env, root, storage, run, flush, queue, start } = await managed(t)
  env.OPENAI_API_KEY = 'simulation'
  const calls = stubSummary(t, example)
  await run(start)
  while (queue[0].step !== 'summarize') await run(queue.shift()!)
  await flush()
  const summarize = queue.shift()!
  const prepare = env.DB.prepare.bind(env.DB)
  let outages = 0
  t.mock.method(env.DB, 'prepare', (query: string) => {
    if (
      query.includes('design_session_deletions') &&
      storage.has(root + 'generated-claim.json') &&
      outages === calls()
    ) {
      outages++
      throw Error('Temporary outage')
    }
    return prepare(query)
  })
  await run(summarize, 1, true)
  assert.equal(calls(), 0)
  assert.equal(JSON.parse(storage.get(root + 'generated-response.json')!).status, 'transport_error')
  await run({ ...summarize, key: 'retry-before-send' })
  await flush()
  assert.equal(outages, 2)
  assert.equal(calls(), 1)
  assert.equal(JSON.parse(storage.get(root + 'generated-retry-response.json')!).status, 'completed')
  assert.ok(storage.has(root + 'summary.json'))
})

test('a racing background progress write can retry only cleanup after deletion', async (t) => {
  const { id, env, storage, run, flush, erase, queue, start, phases } = await managed(t)
  const gate = Promise.withResolvers<void>()
  const bucket = env.SESSION_BUCKET!
  const put = bucket.put.bind(bucket)
  const key = 'recorder-progress/' + id + '.json'
  const pending = Promise.withResolvers<void>()
  t.mock.method(bucket, 'put', async (...args: Parameters<typeof put>) => {
    if (args[0] === key) {
      pending.resolve()
      await gate.promise
    }
    return put(...args)
  })
  await run(start)
  await pending.promise
  queue.length = 0
  await erase()
  const failure = t.mock.method(bucket, 'list', async () => {
    throw Error('Temporary outage')
  })
  gate.resolve()
  await flush()
  assert.ok(storage.has(key))
  assert.deepEqual(queue, [{ id, step: 'cleanup' }])
  await run(queue[0], 1, true)
  failure.mock.restore()
  await run(queue.shift()!, 2)
  await flush()
  assert.ok(!storage.has(key))
  assert.deepEqual(phases, [])
  assert.deepEqual(queue, [])
})

async function ownerReader(env: Env, id: string) {
  env.ORIGIN = 'https://studio.example'
  env.OWNER_ID = '55'
  await env.DB.exec("INSERT INTO members(id,login,role) VALUES ('55','team','owner')")
  await env.DB.prepare("INSERT INTO sessions(hash,memberId,expires,kind) VALUES (?, '55', ?, 'web')")
    .bind(createHash('sha256').update('reader').digest('base64url'), Date.now() + 60000)
    .run()
  const send = (path: string) =>
    route(
      new Request(env.ORIGIN + '/api/design-sessions' + path, { headers: { Cookie: '__Host-studio=reader' } }),
      env,
    )
  const get = (suffix: string) => send('/' + id + suffix)
  const check = async (expected: SessionDetail['status']) => {
    const list = (await (await send('')).json()) as { sessions: { id: string; status: string }[] }
    assert.equal(list.sessions.find((s) => s.id === id)?.status, expected)
    const page = (await (await get('')).json()) as SessionDetail
    assert.equal(page.status, expected)
    return page
  }
  return { get, check }
}

test('a solo Discord mic check reaches Studiowick with one linked speaker, timed audio and a cited summary section', async (t) => {
  const speaker = original.speakers[0]
  const durationMs = 4500
  const manifest = {
    ...original,
    durationMs,
    speakers: [{ ...speaker, chunks: [{ ...chunk(0, 0), durationMs }] }],
  }
  const { id, env, root, storage, queue, phases, flush, run } = await managed(t, undefined, manifest)
  env.OPENAI_API_KEY = 'simulation'
  const text = 'Mic check, one two.'
  const audio = { text, segments: [{ start: 0.75, end: 2.125, text }] }
  const whisper = t.mock.method(env.AI!, 'run', async () => audio)
  const summary = {
    overview: 'A brief microphone check.',
    sections: [
      {
        category: 'Equipment',
        title: 'Mic check',
        takeaway: 'The mic works.',
        body: 'The speaker counted to two.',
        cueIds: ['s0p0c0'],
      },
    ],
  }
  let prompt = ''
  const generated = stubSummary(t, { summary, items: [] }, (value) => (prompt = value))
  for (const key of ['chunks/0/0.flac', 'manifest.json']) {
    await run({ action: 'PutObject', object: { key: root + key } })
    await flush()
  }
  while (queue.length) {
    await run(queue.shift()!)
    await flush()
  }
  assert.equal(whisper.mock.callCount(), 1)
  assert.equal(generated(), 1)
  assert.match(prompt, /Never invent other speakers, infer consensus/)
  assert.match(prompt, /mic check.*empty items array/)
  assert.deepEqual(phases, ['processing', 'transcribed', 'ready'])
  assert.deepEqual(JSON.parse(storage.get(root + 'whisper/0/0.json')!), audio)
  assert.match(
    storage.get(root + 'transcript.vtt')!,
    /s0p0c0\n00:00:00\.750 --> 00:00:02\.125\n<v Member>Mic check/,
  )

  const { get, check } = await ownerReader(env, id)
  const page = await check('ready')
  assert.deepEqual(page.participants, [{ name: 'Member', discordName: speaker.name, githubLogin: 'team' }])
  assert.deepEqual(page.cues, [{ id: 's0p0c0', speaker: 'Member', startMs: 750, endMs: 2125, text }])
  assert.deepEqual(page.summary, { ...summary, origin: 'generated' })
  assert.deepEqual(page.items, [])
  assert.ok(isSessionLink('/#/sessions/' + page.id))
  assert.ok(isSessionLink('/#/sessions/' + page.id + '?cue=' + page.cues[0].id))
  assert.equal(await (await get('/audio')).text(), 'audio')
})

test('managed Discord sessions report progress once per phase and skip late updates', async (t) => {
  const { id, env, queue, phases, flush, run, start } = await managed(t)
  env.OPENAI_API_KEY = 'simulation'
  stubSummary(t, example, (prompt) => assert.doesNotMatch(prompt, /Only one speaker/))
  await run(start)
  await flush()
  assert.deepEqual(phases, ['processing'])
  while (queue[0].step !== 'summarize') await run(queue.shift()!)
  await flush()
  assert.deepEqual(phases, ['processing', 'transcribed'])
  await run(queue.shift()!)
  await run(start)
  await run({ id, step: 'assemble' })
  await flush()
  assert.deepEqual(phases, ['processing', 'transcribed', 'ready'])
})

test('transcript and audio are available during summarization, and only the saved result makes the session ready', async (t) => {
  const { id, env, queue, phases, flush, run, start, erase } = await managed(t)
  const { get, check } = await ownerReader(env, id)
  env.OPENAI_API_KEY = 'simulation'
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const api = t.mock.method(globalThis, 'fetch', async () => {
    entered.resolve()
    await release.promise
    return Response.json({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: JSON.stringify(example) }] }],
    })
  })
  await run(start)
  await flush()
  await check('processing')
  while (queue[0].step !== 'summarize') await run(queue.shift()!)
  await flush()
  const summary = queue.shift()!
  const page = await check('summarizing')
  assert.equal(page.completed, page.total)
  assert.ok(page.cues.length)
  assert.equal(page.summary, undefined)
  for (const resource of ['/audio', '/transcript.vtt', '/transcript.json'])
    assert.equal((await get(resource)).status, 200)
  assert.equal((await get('/summary.json')).status, 404)
  const active = run(summary)
  await entered.promise
  await run(summary)
  await check('summarizing')
  await flush()
  assert.deepEqual(phases, ['processing', 'transcribed'])
  release.resolve()
  await active
  await flush()
  assert.equal((await check('ready')).summary?.origin, 'generated')
  assert.equal((await get('/summary.json')).status, 200)
  await run(start)
  await run(summary)
  await run({ step: 'assemble', id })
  await flush()
  assert.equal(api.mock.callCount(), 1)
  assert.deepEqual(queue, [])
  assert.deepEqual(phases, ['processing', 'transcribed', 'ready'])
  await erase()
  assert.equal(
    await env.DB.prepare('SELECT * FROM design_session_summaries WHERE sessionId=?').bind(id).first(),
    null,
  )
})

test('an indexed archive uses D1 alone and older transcripts reflect actual R2 summaries', async (t) => {
  const { env, storage, send, detail } = await ready(t)
  const head = t.mock.method(env.SESSION_BUCKET!, 'head')
  const get = t.mock.method(env.SESSION_BUCKET!, 'get')
  const status = async () => ((await (await send('')).json()) as { sessions: SessionDetail[] }).sessions[0].status
  assert.equal(await status(), 'transcribed')
  assert.equal(head.mock.callCount(), 0)
  assert.equal(get.mock.callCount(), 0)
  await env.DB.exec("DELETE FROM design_session_summaries WHERE sessionId='trial'")
  for (const phase of ['transcribed', 'summarizing', 'summary_failed', 'ready'] as const) {
    if (phase === 'summarizing') storage.set(base + 'generated-claim.json', '{}')
    if (phase === 'summary_failed') storage.set(base + 'generated-error.json', '{}')
    if (phase === 'ready') storage.set(base + 'summary.json', '[]')
    assert.equal(await status(), phase)
    assert.equal((await detail()).status, phase)
  }
})

test('a lost summary dispatch or an abandoned claim can exhaust without losing the transcript or paying twice', async (t) => {
  for (const failure of ['dispatch', 'claim']) {
    const { id, env, queue, run, start, flush, storage, root } = await managed(t)
    const { get, check } = await ownerReader(env, id)
    env.OPENAI_API_KEY = 'simulation'
    const calls = stubSummary(t, example)
    await run(start)
    while (queue[0].step !== 'assemble') await run(queue.shift()!)
    if (failure === 'dispatch') {
      t.mock.method(env.SESSION_QUEUE!, 'send', async () => {
        throw Error('Dispatch failed')
      })
    } else {
      await run(queue.shift()!)
      storage.set(root + 'generated-claim.json', '{}')
    }
    const job = queue.shift()!
    await run(job, 3, true)
    await check('summarizing')
    await run(job, 4, true)
    await flush()
    await check('summary_failed')
    assert.equal((await get('/audio')).status, 200)
    assert.equal((await get('/transcript.json')).status, 200)
    assert.equal(calls(), 0)
  }
})

test('a provider key alone never enables hosted summaries, even for delayed queue messages', async (t) => {
  const { env, run, start, queue, id, flush, phases, root, storage } = await managed(t)
  env.OPENAI_API_KEY = 'simulation'
  delete env.SESSION_SUMMARIES
  const calls = stubSummary(t, example)
  await run(start)
  while (queue.length) await run(queue.shift()!)
  env.SESSION_SUMMARIES = '0'
  await run({ id, step: 'summarize' })
  storage.set(root + 'summary.json', '[]')
  await run({ id, step: 'regenerate' })
  await flush()
  assert.deepEqual(phases, ['processing', 'transcript_only'])
  assert.equal(calls(), 0)
  assert.equal(storage.has(root + 'generated-claim.json'), false)
})

test('no speech skips summarization and stays distinct from a transcript with summaries disabled', async (t) => {
  const { id, env, run, start, queue, flush, phases } = await managed(t)
  env.OPENAI_API_KEY = 'simulation'
  t.mock.method(env.AI!, 'run', async () => ({ text: '' }))
  const calls = stubSummary(t, example)
  const { get, check } = await ownerReader(env, id)
  await run(start)
  await flush()
  while (queue.length) await run(queue.shift()!)
  await run(start)
  await run({ id, step: 'assemble' })
  await run({ id, step: 'summarize' })
  await flush()
  assert.deepEqual((await check('no_speech')).cues, [])
  assert.equal((await get('/audio')).status, 200)
  assert.deepEqual(phases, ['processing', 'no_speech'])
  assert.deepEqual(queue, [])
  assert.equal(calls(), 0)
})

test('Discord progress never blocks audio jobs and pending updates drain in order', async (t) => {
  const { id, env, queue, phases, flush, run, start } = await managed(t)
  const gate = Promise.withResolvers<void>()
  const service = env.RECORDER!
  env.RECORDER = {
    async fetch(input, init) {
      await service.fetch(input, init)
      await gate.promise
      throw Error('Recorder offline')
    },
  }
  await run(start)
  while (queue.length) await run(queue.shift()!)
  assert.deepEqual(phases, ['processing'])
  gate.resolve()
  await flush()
  assert.deepEqual(phases, ['processing', 'transcript_only'])
  await (await ownerReader(env, id)).check('transcribed')
})

test('Discord progress only reports transcription and paid summary failures on exhaustion', async (t) => {
  const { id, env, queue, root, storage, phases, flush, run, start } = await managed(t)
  const { check, get } = await ownerReader(env, id)
  env.OPENAI_API_KEY = 'simulation'
  const bad = structuredClone(example)
  bad.items[0].cueIds = ['missing']
  const calls = stubSummary(t, bad)
  await run(start)
  await flush()
  const first = queue[0]
  storage.delete(root + first.key)
  await run(first, 3, true)
  await flush()
  assert.deepEqual(phases, ['processing'])
  await run(first, 4, true)
  await flush()
  assert.deepEqual(phases, ['processing', 'failed'])
  storage.set(root + first.key, 'flac')
  while (queue[0].step !== 'summarize') await run(queue.shift()!)
  await flush()
  const summary = queue.shift()!
  await run(summary, 3, true)
  await flush()
  assert.deepEqual(phases, ['processing', 'failed', 'transcribed'])
  await check('summarizing')
  await run(summary, 4, true)
  await run(summary, 4, true)
  await run(start)
  await run({ id, step: 'assemble' })
  await flush()
  await check('summary_failed')
  assert.equal((await get('/transcript.vtt')).status, 200)
  assert.deepEqual(queue, [])
  assert.deepEqual(phases, ['processing', 'failed', 'transcribed', 'summary_failed'])
  assert.equal(calls(), 1)
})

test('recorder delivery is disabled for local previews and non-recorder session IDs', async (t) => {
  for (const id of ['trial', 'discord-other', undefined]) {
    const { env, run, start, flush, phases } = await managed(t, id)
    if (!id) env.LOCAL_DOCS = {} as Env['LOCAL_DOCS']
    await run(start)
    await flush()
    assert.deepEqual(phases, [])
  }
})
