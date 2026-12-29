import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { database } from '../scripts/database.ts'
import { registerSession, designSessions } from './design-sessions.ts'
import { route } from './router.ts'
import { indexSessions } from './search-index.ts'
import { sessionQueue } from './session-queue.ts'
import { searchWorkspace, searchSchema } from './workspace-search.ts'
import type { Env, Member } from './shared.ts'
import type { SearchPage } from './search-types.ts'

const owner: Member = { id: '33', login: 'owner', role: 'owner' }
const reviewer: Member = { id: '44', login: 'reviewer', role: 'contributor' }
const sessionId = 'design-trial'
const origin = 'https://example.org'
const base = origin + '/api/design-sessions/' + sessionId
const prefix = 'design-sessions/' + sessionId + '/'
const cueId = 's0p1c1'
const item = {
  id: 'item-1',
  area: 'Planning',
  kind: 'Proposal',
  title: 'Reserve space',
  detail: 'Reserve room for a caption.',
  cueIds: [cueId],
}
const summary = {
  origin: 'generated',
  overview: 'Budget report',
  sections: [{ title: 'Cost', body: 'A higher tariff.', cueIds: [cueId] }],
}
function post(url: string, data: unknown, method = 'POST') {
  return new Request(url, {
    method,
    headers: { origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
}
async function setup(t: TestContext) {
  const DB = database()
  t.after(() => DB.close())
  await DB.exec("INSERT INTO members(id,login,role) VALUES ('33','owner','owner'),('44','reviewer','contributor')")
  const data = new Map<string, string>()
  const reads: string[] = []
  const env = {
    ORIGIN: origin,
    OWNER_ID: owner.id,
    DB,
    SESSION_REVIEWERS: reviewer.id,
    SESSION_QUEUE: {},
    AI: {},
    SESSION_BUCKET: {
      head: async (key: string) => {
        reads.push(key)
        return data.has(key) ? { size: data.get(key)!.length } : null
      },
      get: async (key: string) => {
        reads.push(key)
        return data.has(key) ? new Response(data.get(key)) : null
      },
      list: async () => ({ objects: [], truncated: false }),
      delete: async () => {},
    },
  } as unknown as Env
  await registerSession(DB, {
    version: 1,
    id: sessionId,
    title: 'Layout workshop',
    recordedAt: '2026-12-15T07:58:00Z',
    durationMs: 10800000,
    speakers: [
      {
        name: 'Ari',
        source: 'source/0.flac',
        chunks: [{ key: 'chunks/0/0.flac', startMs: 0, durationMs: 120000 }],
      },
    ],
  })
  await DB.exec(
    "UPDATE design_sessions SET status='ready'; INSERT INTO design_session_summaries VALUES('design-trial','ready')",
  )
  data.set(
    prefix + 'transcript.json',
    JSON.stringify([
      { id: cueId, speaker: 'Ari', text: 'A trade sample by the café.', startMs: 3000, endMs: 5300 },
    ]),
  )
  data.set(prefix + 'summary.json', JSON.stringify({ summary, items: [item] }))
  const search = (query: string, me = owner) => searchWorkspace(env, me, { query, sources: ['sessions'] }, true)
  return { DB, env, search, reads, data }
}
test('a three-hour transcript indexes once, returns late speaker cues and paginates without rereading storage', async (t) => {
  const { data, search, env, reads, DB } = await setup(t)
  const cues = Array.from({ length: 7200 }, (_, i) => ({
    id: 's0p1c' + i,
    speaker: i % 2 ? 'Ari' : 'Jo',
    startMs: i * 1500,
    endMs: (i + 1) * 1500,
    text: 'Compare two paper stocks. ' + (i >= 7196 ? 'Printable poster.' : 'Continue with the next size.'),
  }))
  data.set(prefix + 'transcript.json', JSON.stringify(cues))
  const first = await searchWorkspace(env, owner, { query: 'post print', speaker: '@ari', limit: 1 }, true)
  assert.equal(first.nextOffset, 1)
  assert.equal(first.results[0].cueId, 's0p1c7197')
  assert.equal(first.results[0].startMs, 7197 * 1500)
  assert.equal(first.results[0].url, '#/sessions/design-trial?cue=s0p1c7197')
  const count = reads.length
  const second = await searchWorkspace(
    env,
    owner,
    { query: '"printable poster"', sessionId, speaker: 'Ari', limit: 1, offset: 1 },
    true,
  )
  assert.equal(second.nextOffset, null)
  assert.equal(second.results[0].cueId, 's0p1c7199')
  assert.equal((await search('workshop')).results.length, 1)
  assert.equal(reads.length, count)
  assert.equal(await DB.prepare('SELECT COUNT(*) n FROM studio_passages').first('n'), 7204)
})
test('old tasks, edits and comments refresh with their source, including exact task ID lookups', async (t) => {
  const { DB, env } = await setup(t)
  const find = (query: string, includeArchived = false) =>
    searchWorkspace(env, owner, { query, sources: ['tasks'], includeArchived }, false)
  assert.deepEqual((await find('newsletter')).results, [])
  await DB.exec(`INSERT INTO tasks (id,title,source,createdAt,updatedAt,writeKey,createdBy)
    VALUES (1,'Newsletter','web','today','today','a','33'), (12,'Newsletter two','web','today','today','b','33')`)
  assert.deepEqual(
    (await find('sw-1')).results.map((r) => r.id),
    ['SW-1'],
  )
  assert.equal((await find('news')).results.length, 2)
  await DB.exec("INSERT INTO task_history VALUES (1,1,'today','owner','{}','Install a radiator')")
  assert.equal((await find('news radiat')).results[0].id, 'SW-1')
  await DB.exec('UPDATE tasks SET archived=1 WHERE id=1')
  assert.deepEqual((await find('radiat')).results, [])
  assert.equal((await find('radiat', true)).results[0].archived, true)
  await DB.exec("UPDATE task_history SET note='Replaced' WHERE taskId=1")
  assert.deepEqual((await find('radiat', true)).results, [])
})
test('one incomplete recording cannot serve old hits or suppress the rest of the archive', async (t) => {
  const { DB, search } = await setup(t)
  await DB.exec(`INSERT INTO design_sessions(id,recordedAt,manifest,total,status)
    SELECT 'broken',recordedAt,json_set(manifest,'$.id','broken'),total,'ready' FROM design_sessions`)
  const result = await search('sample')
  assert.deepEqual(
    result.results.map((r) => r.id),
    [sessionId],
  )
  assert.equal(result.warnings?.length, 1)
})
test('a session transitions from metadata through speaker cues to generated reviews without manual reindexing', async (t) => {
  const { DB, env, search } = await setup(t)
  await DB.exec("UPDATE design_sessions SET status='processing';DELETE FROM design_session_summaries")
  assert.equal((await search('workshop')).results[0].kind, 'session')
  assert.deepEqual((await search('sample')).results, [])
  await DB.exec(
    "UPDATE design_sessions SET status='ready';INSERT INTO design_session_summaries VALUES('design-trial','summarizing')",
  )
  assert.equal((await search('sample')).results[0].startMs, 3000)
  assert.deepEqual((await search('tariff')).results, [])
  await DB.exec("UPDATE design_session_summaries SET status='ready'")
  assert.equal((await search('tariff')).results[0].kind, 'summary')
  assert.equal((await search('sample')).results.length, 1)
  assert.deepEqual(
    (await searchWorkspace(env, owner, { query: 'sample', sources: ['sessions', 'tasks'] }, false)).results,
    [],
  )
})
test('web endpoint checks membership, origin, literal query syntax and a changing preview', async (t) => {
  const { env, DB } = await setup(t)
  const url = origin + '/api/search'
  assert.equal((await route(post(url, { query: 'trade' }), env)).status, 401)
  const foreign = post(url, { query: 'trade' })
  foreign.headers.set('Origin', 'https://other.example')
  assert.equal((await route(foreign, env)).status, 403)
  let doc = '# Market\n## Warehouse\nCard racks on the west wall.'
  const path = 'docs/market.md'
  env.LOCAL_DOCS = { list: async () => [path], read: async () => new TextEncoder().encode(doc) }
  await DB.exec("INSERT INTO members(id,login,role) VALUES ('local','local','viewer')")
  for (const query of ['', '  ', ' - * ( ) ', 'a'.repeat(181)]) {
    assert.equal((await route(post(url, { query }), env)).status, 400)
  }
  assert.equal((await route(post(url, { query: 'trade', sources: ['sessions'] }), env)).status, 403)
  const find = async (query: string) => {
    const res = await route(post(url, { query }), env)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store')
    return ((await res.json()) as SearchPage).results
  }
  assert.deepEqual(await find('sample'), [])
  assert.deepEqual(await find('color OR "sample"'), [])
  assert.deepEqual(await find('bucket:sessions'), [])
  assert.deepEqual(await find('"west color"'), [])
  const [first] = await find('racks car')
  assert.equal(first.url, '#/docs/docs/market.md?section=Warehouse')
  await DB.prepare("INSERT INTO comments(thread,actor,text,at) VALUES(?,'editor','Make it stackable','today')")
    .bind(path)
    .run()
  assert.equal((await find('stack'))[0].kind, 'comment')
  doc = '# Market\n## Warehouse\nUpdated shelving.'
  assert.deepEqual(await find('racks'), [])
  assert.equal((await find('shelv'))[0].kind, 'document')
  env.LOCAL_DOCS.list = async () => []
  assert.deepEqual(await find('stack'), [])
})
test('active reviews, notes and indexes follow the approved version and retire with a deleted session', async (t) => {
  const { env, data, search, DB } = await setup(t)
  const note = async (text: string) =>
    designSessions(post(base + '/review', { itemId: item.id, selected: true, note: text }), env, reviewer)
  assert.equal((await search('cafe')).results[0].speaker, 'Ari')
  assert.equal((await search('Planning')).results[0].kind, 'review')
  assert.equal((await search('tariff')).results[0].cueId, cueId)
  await note('Private feedback')
  assert.equal((await search('feedback', reviewer)).results[0].kind, 'note')
  assert.deepEqual((await search('feedback', owner)).results, [])
  await note('Different annotation')
  assert.deepEqual((await search('feedback', reviewer)).results, [])
  assert.equal((await search('annotation', reviewer)).results.length, 1)
  data.set(prefix + 'generated-approved.json', '{}')
  data.set(
    prefix + 'generated.json',
    JSON.stringify({
      summary,
      items: [{ ...item, title: 'Other choice', detail: 'Catering services', id: 'generated-1' }],
    }),
  )
  let ack = 0
  await sessionQueue(
    {
      messages: [{ body: { id: sessionId, step: 'index' }, ack: () => ack++, retry: assert.fail }],
    } as unknown as MessageBatch,
    env,
  )
  assert.equal(ack, 1)
  assert.deepEqual((await search('annotation', reviewer)).results, [])
  assert.deepEqual((await search('reserve')).results, [])
  const [newHit] = (await search('catering')).results
  assert.equal(newHit.itemId, 'generated-1')
  const response = await designSessions(post(base, { confirm: sessionId }, 'DELETE'), env, owner)
  assert.equal(response.status, 200)
  assert.deepEqual((await search('catering')).results, [])
  assert.equal(await DB.prepare('SELECT count(*) AS n FROM studio_passages').first('n'), 0)
})
test('topic promotion selects the same version for reading, downloading, reviewing and searching', async (t) => {
  const { env, data, DB, search } = await setup(t)
  const read = async () =>
    (await designSessions(new Request(base), env, owner)).json() as Promise<
      import('./session-types.ts').SessionDetail
    >
  const note = (itemId: string) =>
    designSessions(post(base + '/review', { itemId, selected: true, note: 'Feedback' }), env, owner)
  data.set(prefix + 'generated-approved.json', '{}')
  data.set(prefix + 'generated.json', JSON.stringify({ summary, items: [{ ...item, id: 'generated-1' }] }))
  const section = {
    ...summary.sections[0],
    category: 'Industry',
    takeaway: 'Limit tariffs on imports.',
    body: 'Reduce customs delays.',
  }
  const candidate = {
    summary: { ...summary, sections: [section] },
    items: [{ ...item, id: 'topic-1', title: 'Customs cap', detail: 'Review fees.' }],
  }
  data.set(prefix + 'topics.json', JSON.stringify(candidate))
  assert.equal((await read()).items[0].id, 'generated-1')
  await note('generated-1')
  assert.equal((await search('feedback')).results.length, 1)
  assert.deepEqual((await search('imports')).results, [])
  data.set(prefix + 'topics-approved.json', '{"version":1}')
  await indexSessions(env, sessionId, true)
  const selected = await read()
  assert.deepEqual(selected.summary?.sections[0], section)
  assert.deepEqual(selected.reviews, {})
  assert.deepEqual(selected.items, candidate.items)
  assert.deepEqual(await (await designSessions(new Request(base + '/summary.json'), env, owner)).json(), candidate)
  assert.deepEqual((await search('feedback')).results, [])
  assert.deepEqual((await search('reserve')).results, [])
  assert.equal((await search('industry imports')).results[0].cueId, cueId)
  assert.equal((await search('delays')).results[0].area, 'Industry')
  await assert.rejects(note('generated-1'))
  await note('topic-1')
  assert.equal((await search('feedback')).results[0].itemId, 'topic-1')
  assert.equal(await DB.prepare('SELECT COUNT(*) n FROM design_reviews').first('n'), 2)
  data.delete(prefix + 'topics-approved.json')
  await indexSessions(env, sessionId, true)
  assert.equal((await read()).reviews['generated-1'].note, 'Feedback')
  assert.deepEqual((await search('imports')).results, [])
})
test('deletion while a refresh is reading R2 cannot recreate searchable data', async (t) => {
  const { DB, env } = await setup(t)
  const files = env.SESSION_BUCKET!
  const read = files.get.bind(files)
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  files.get = async (key: string) => {
    started.resolve()
    await gate.promise
    return read(key)
  }
  const pending = indexSessions(env)
  await started.promise
  await designSessions(post(base, { confirm: sessionId }, 'DELETE'), env, owner)
  gate.resolve()
  await assert.rejects(pending, /index changed/)
  assert.equal(await DB.prepare('SELECT count(*) AS n FROM studio_passages').first('n'), 0)
  assert.equal(
    await DB.prepare("SELECT count(*) AS n FROM studio_search_state WHERE bucket LIKE 's%'").first('n'),
    0,
  )
})
test('concurrent rebuilds keep notes unique and an inaccessible source does not suppress other sources', async (t) => {
  const { DB, env, search, reads } = await setup(t)
  await DB.prepare("INSERT INTO design_reviews VALUES(?,?,'item-1',0,'Unique annotation')")
    .bind(sessionId, owner.id)
    .run()
  await Promise.all([indexSessions(env), indexSessions(env)])
  assert.equal((await search('unique')).results.length, 1)
  env.LOCAL_DOCS = {
    list: async () => {
      throw Error('offline')
    },
    read: async () => null,
  }
  const result = await searchWorkspace(env, owner, searchSchema.parse({ query: 'sample' }), true)
  assert.equal(result.results.length, 1)
  assert.ok(result.warnings?.some((w) => w.includes('documents')))
  assert.ok(!reads.some((r) => r.endsWith('.m4a')))
})
