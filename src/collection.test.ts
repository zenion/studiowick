import assert from 'node:assert/strict'
import { test } from 'node:test'
import { documentReader, type Collection, type CollectionResponse } from '../ui/collection.ts'

const documents = [{ path: 'docs/brief.md', title: 'Brief', sha: 'a', text: '# Brief', status: 'proposed' }]
const full = { revision: 'abc', documents }

test('workspace polls do not interrupt a slow read and sign-out discards its result', async () => {
  const slow = Promise.withResolvers<CollectionResponse>()
  const signals: AbortSignal[] = []
  const views: Collection[] = []
  const reader = documentReader(
    'alice',
    false,
    async (_, signal) => {
      signals.push(signal)
      return slow.promise
    },
    (view) => views.push(view),
  )
  const pending = reader.refresh()
  await reader.refresh()
  assert.equal(signals.length, 1)
  assert.equal(signals[0].aborted, false)
  reader.close()
  assert.equal(signals[0].aborted, true)
  slow.resolve(full)
  await pending
  assert.deepEqual(views, [])
})

test('unchanged checks and a temporary outage keep the loaded documents and expose freshness', async () => {
  const replies = [full, new Error('Network unavailable'), { revision: 'abc', unchanged: true as const }]
  const paths: string[] = []
  const views: Collection[] = []
  const reader = documentReader(
    'bob',
    false,
    async (path) => {
      paths.push(path)
      const result = replies.shift()!
      if (result instanceof Error) throw result
      return result
    },
    (view) => views.push(view),
  )
  await reader.refresh()
  await reader.refresh()
  await reader.refresh()
  reader.close()
  assert.deepEqual(paths, [
    '/api/docs?include=text',
    '/api/docs?include=text&revision=abc',
    '/api/docs?include=text&revision=abc',
  ])
  assert.equal(views[1].docs, documents)
  assert.equal(views[1].error, 'Network unavailable')
  assert.equal(views[2].docs, documents)
  assert.equal(views[2].error, undefined)
})

test('a superseded revision is removed and retried before the next workspace poll', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const replies: CollectionResponse[] = [full, { refreshing: true }, { ...full, revision: 'def' }]
  const views: Collection[] = []
  const reader = documentReader(
    'bob',
    false,
    async () => replies.shift()!,
    (view) => views.push(view),
  )
  await reader.refresh()
  await reader.refresh()
  assert.equal(views[1].revision, '')
  assert.deepEqual(views[1].docs, [])
  t.mock.timers.tick(3000)
  await Promise.resolve()
  assert.equal(views[2].revision, 'def')
  reader.close()
})

test('a background refresh keeps the checked text visible and retries only once per poll', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const views: Collection[] = []
  const reader = documentReader(
    'alice',
    false,
    async () => ({ ...full, refreshing: true }),
    (view) => views.push(view),
  )
  await reader.refresh()
  t.mock.timers.tick(3000)
  await Promise.resolve()
  t.mock.timers.tick(3000)
  await Promise.resolve()
  assert.equal(views.length, 2)
  assert.equal(views[1].docs, documents)
  assert.equal(views[1].refreshing, true)
  reader.close()
})

test('a local preview always asks for the full text even though its revision stays local', async () => {
  const paths: string[] = []
  const reader = documentReader(
    'local',
    true,
    async (path) => {
      paths.push(path)
      return { ...full, revision: 'local' }
    },
    () => {},
  )
  await reader.refresh()
  await reader.refresh()
  reader.close()
  assert.deepEqual(paths, ['/api/docs?include=text', '/api/docs?include=text'])
})

test('sidebar groups reflect the workspace folders and their optional indexes', async () => {
  const { documentSections } = await import('../ui/sections.ts')
  const [brief] = documents
  const guide = { ...brief, title: 'Team handbook', path: 'docs/team/index.md' }
  const page = { ...brief, title: 'Interview', path: 'docs/team/interview.md' }
  const nested = { ...brief, title: 'Checklist', path: 'docs/team/onboarding/checklist.md' }
  assert.deepEqual(documentSections([nested, page, guide, brief]), [
    { folder: 'docs', title: 'Project', pages: [brief] },
    { folder: 'docs/team', title: 'Team handbook', index: guide, pages: [page] },
    { folder: 'docs/team/onboarding', title: 'team / onboarding', pages: [nested] },
  ])
})
