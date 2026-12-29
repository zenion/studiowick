import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { database } from '../scripts/database.ts'
import { sessionQueue } from './session-queue.ts'
import type { Env } from './shared.ts'

const id = 'discord-11111111-1111-4111-b111-111111111111'
const base = 'design-sessions/' + id + '/'
const job = { id, step: 'topics' }
const cue = { id: 's0p0c0', speaker: 'Morgan', text: 'Compare both layouts.', startMs: 0, endMs: 1000 }
const summary = {
  overview: 'Compare two menu layouts.',
  sections: [
    {
      category: 'Layout',
      title: 'Mobile menu',
      takeaway: 'Check readability on small screens.',
      body: 'Compare completion times for a phone and a tablet.',
      cueIds: [cue.id],
    },
  ],
}
const item = {
  area: 'Layout',
  kind: 'Action',
  title: 'Compare both layouts',
  detail: 'Measure how long it takes to find the same page.',
  cueIds: [cue.id],
}

async function setup(t: TestContext, prior: 'legacy' | 'approved' | 'automatic' = 'automatic') {
  const DB = database()
  t.after(() => DB.close())
  await DB.prepare(
    "INSERT INTO design_sessions(id, recordedAt, manifest, total, completed, status) VALUES (?, 'today', '{}', 1, 1, 'ready')",
  )
    .bind(id)
    .run()
  if (prior === 'automatic')
    await DB.prepare("INSERT INTO design_session_summaries(sessionId, status) VALUES (?, 'ready')").bind(id).run()
  const saved = JSON.stringify({ summary: { origin: 'generated', overview: 'Previous' }, items: [] })
  const files = new Map([
    [base + 'transcript.json', JSON.stringify([cue])],
    [base + 'summary.json', prior === 'automatic' ? saved : '[{"id":"item-1"}]'],
    [base + 'generated-claim.json', '{}'],
    [base + 'generated-response.json', '{}'],
  ])
  if (prior === 'approved') {
    files.set(base + 'generated-approved.json', '{"version":1}')
    files.set(base + 'generated.json', saved)
  }
  const env = {
    DB,
    SESSION_BUCKET: {
      head: async (key: string) => (files.has(key) ? { size: files.get(key)!.length } : null),
      get: async (key: string) => (files.has(key) ? new Response(files.get(key)) : null),
      put: async (key: string, value: string, opts: { onlyIf: Headers }) => {
        assert.equal(opts.onlyIf.get('If-None-Match'), '*')
        if (files.has(key)) return null
        files.set(key, value)
        return {}
      },
      list: async ({ prefix }: { prefix: string }) => ({
        objects: [...files.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })),
      }),
      delete: async (keys: string | string[]) => [keys].flat().forEach((k) => files.delete(k)),
    },
    SESSION_QUEUE: {},
    SESSION_SUMMARIES: '1',
    AI: {},
    OPENAI_API_KEY: 'simulation',
    RECORDER: { fetch: async () => new Response() },
  } as unknown as Env
  const draft = { summary: structuredClone(summary), items: [item] }
  const send = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.ok(files.has(base + 'topics-claim.json'))
    assert.deepEqual(JSON.parse(JSON.parse(init.body as string).input), [
      { id: cue.id, speaker: cue.speaker, text: cue.text },
    ])
    return Response.json({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: JSON.stringify(draft) }] }],
    })
  })
  const deliver = async (body: unknown = job) => {
    const ack = t.mock.fn()
    const waitUntil = t.mock.fn()
    const messages = [{ body, attempts: 4, ack, retry: () => assert.fail('unexpected retry') }]
    await sessionQueue({ messages } as unknown as MessageBatch, env, { waitUntil })
    assert.equal(ack.mock.callCount(), 1)
    assert.equal(waitUntil.mock.callCount(), 0)
  }
  const erase = () => DB.prepare('INSERT INTO design_session_deletions(id) VALUES (?)').bind(id).run()
  return { DB, files, send, draft, deliver, erase }
}

for (const prior of ['legacy', 'approved', 'automatic'] as const) {
  test('topics stages one private candidate and replays without billing for ' + prior + ' reviews', async (t) => {
    const { DB, files, send, draft, deliver } = await setup(t, prior)
    if (prior === 'automatic') draft.items = []
    const before = new Map(files)
    await Promise.all([deliver(), deliver()])
    await deliver()
    assert.equal(send.mock.callCount(), 1)
    const raw = files.get(base + 'topics.json')!
    assert.deepEqual(JSON.parse(raw), {
      summary: { ...summary, origin: 'generated' },
      items: draft.items.map((row) => ({ ...row, id: 'topic-1' })),
    })
    assert.equal(files.size, before.size + 3)
    for (const [key, value] of before) assert.equal(files.get(key), value)
    assert.equal(files.has(base + 'topics-approved.json'), false)
    assert.equal(await DB.prepare('SELECT status FROM design_sessions').first('status'), 'ready')
    assert.equal(
      await DB.prepare('SELECT status FROM design_session_summaries').first('status'),
      prior === 'automatic' ? 'ready' : null,
    )
    files.delete(base + 'topics.json')
    await deliver()
    assert.equal(files.get(base + 'topics.json'), raw)
    assert.equal(send.mock.callCount(), 1)
  })
}

test('topics cannot be triggered by uploads, incomplete reviews, stale approvals or deleted sessions', async (t) => {
  const { DB, files, send, deliver, erase } = await setup(t)
  await deliver({ action: 'PutObject', object: { key: base + 'topics.json' } })
  await deliver({ ...job, key: 'retry-before-send' })
  await DB.exec("UPDATE design_sessions SET status='processing'")
  await deliver()
  await DB.exec(
    "UPDATE design_sessions SET status='ready'; UPDATE design_session_summaries SET status='summarizing'",
  )
  await deliver()
  await DB.exec("UPDATE design_session_summaries SET status='ready'")
  files.set(base + 'topics-approved.json', '{}')
  await deliver()
  files.delete(base + 'topics-approved.json')
  files.set(base + 'generated-approved.json', '{}')
  await deliver()
  files.delete(base + 'generated-approved.json')
  files.delete(base + 'summary.json')
  await deliver()
  files.set(base + 'summary.json', '[]')
  assert.equal(files.has(base + 'topics-claim.json'), false)
  await erase()
  await deliver()
  assert.equal(files.size, 0)
  assert.equal(send.mock.callCount(), 0)
})

test('invalid topic references remain private and a missing response never releases the claim', async (t) => {
  const { files, draft, send, deliver } = await setup(t)
  draft.summary.sections[0].cueIds = ['invented']
  await deliver()
  await deliver()
  assert.equal(JSON.parse(files.get(base + 'topics-error.json')!).error, 'invalid_review')
  assert.equal(JSON.parse(files.get(base + 'topics-response.json')!).text, JSON.stringify(draft))
  assert.equal(files.has(base + 'topics.json'), false)
  files.delete(base + 'topics-response.json')
  await deliver()
  assert.equal(send.mock.callCount(), 1)
})

test('an ambiguous topic request never retries against either the initial or topic claim', async (t) => {
  const { files, send, deliver } = await setup(t)
  send.mock.mockImplementation(async () => {
    throw Error('connection lost')
  })
  await deliver()
  await deliver()
  await deliver({ ...job, key: 'retry-before-send' })
  assert.equal(send.mock.callCount(), 1)
  assert.equal(JSON.parse(files.get(base + 'topics-error.json')!).error, 'transport_error')
  assert.equal(files.get(base + 'generated-response.json'), '{}')
  assert.equal(files.has(base + 'generated-retry-claim.json'), false)
  assert.equal(files.has(base + 'topics.json'), false)
})

test('deletion while awaiting a summary discards the response and prevents topic retries', async (t) => {
  const { files, send, deliver, erase } = await setup(t)
  send.mock.mockImplementation(async () => {
    await erase()
    return Response.json({ status: 'completed' })
  })
  await deliver()
  await deliver()
  assert.equal(files.size, 0)
  assert.equal(send.mock.callCount(), 1)
})
