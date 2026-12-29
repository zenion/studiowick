import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { database } from '../scripts/database.ts'
import { cachedCollection, invalidate, refreshCache } from './doc-cache.ts'
import { docsWebhook } from './webhook.ts'
import type { Env } from './shared.ts'

function fixture(t: TestContext) {
  const DB = database()
  t.after(() => DB.close())
  const env: Env = {
    DB,
    REPO: 'editor/studio',
    BRANCH: 'main',
    DOCS_WEBHOOK_SECRET: 'test-only',
    APP_ID: '',
    INSTALLATION_ID: '',
    PRIVATE_KEY: '',
    CLIENT_ID: '',
    CLIENT_SECRET: '',
    OWNER_ID: '',
    ORIGIN: 'https://studio.example',
  }
  const jobs: Promise<unknown>[] = []
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      jobs.push(p)
    },
  }
  return { env, ctx, jobs }
}
function snapshot(revision: string) {
  return {
    revision,
    documents: ['index', 'vision'].map((title) => ({
      title,
      path: 'docs/' + title + '.md',
      sha: revision + title,
      status: 'agreed',
      text: '# ' + title + ' at ' + revision,
    })),
  }
}
test('D1 serves one verified collection across users and returns only a revision on repeat polls', async (t) => {
  const { env, ctx, jobs } = fixture(t)
  let loads = 0
  const load = async () => {
    loads++
    return snapshot('a')
  }
  const cold = await cachedCollection(env, load, null, ctx)
  assert.deepEqual(cold?.documents, snapshot('a').documents)
  const warm = await cachedCollection({ ...env }, load, null, ctx)
  assert.deepEqual(warm, cold)
  const same = await cachedCollection(env, load, 'a', ctx)
  assert.equal(same?.unchanged, true)
  assert.equal(same?.documents, undefined)
  assert.equal(loads, 1)
  assert.equal(jobs.length, 0)
  const staging = await cachedCollection({ ...env, BRANCH: 'test' }, async () => snapshot('b'), 'a', ctx)
  assert.equal(staging?.revision, 'b')
  assert.equal((await cachedCollection(env, load, null))?.revision, 'a')
})

test('a missed delivery triggers background verification without losing unchanged text', async (t) => {
  const { env, ctx, jobs } = fixture(t)
  await refreshCache(env, async () => snapshot('a'))
  const expire = async () => env.DB.exec('UPDATE doc_cache SET checked=checked-125000')
  await expire()
  const stale = await cachedCollection(
    env,
    async (_, prev) => {
      assert.equal(prev, 'a')
      return { revision: 'a', documents: [] }
    },
    null,
    ctx,
  )
  assert.equal(stale?.refreshing, true)
  assert.equal(jobs.length, 1)
  await Promise.all(jobs)
  assert.deepEqual(
    (await cachedCollection(env, async () => snapshot('b'), null))?.documents,
    snapshot('a').documents,
  )
  await expire()
  // MCP revalidates synchronously when the source check is due.
  const updated = await cachedCollection(env, async () => snapshot('b'), null)
  assert.deepEqual(updated?.documents, snapshot('b').documents)
  await env.DB.exec('UPDATE doc_cache SET checked=checked-601000')
  await assert.rejects(
    cachedCollection(
      env,
      async () => {
        throw Error('offline')
      },
      null,
      ctx,
    ),
    /offline/,
  )
  assert.equal((await cachedCollection(env, async () => snapshot('c'), null, ctx))?.revision, 'c')
})

test('a push during a slow refresh cancels its lease, even across Worker isolates', async (t) => {
  const { env, ctx } = fixture(t)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const slow = refreshCache(env, async () => {
    started.resolve()
    await release.promise
    return snapshot('a')
  })
  await started.promise
  assert.equal(await cachedCollection({ ...env }, async () => snapshot('should-not-load'), null, ctx), null)
  await invalidate(env)
  await refreshCache({ ...env }, async () => snapshot('b'))
  release.resolve()
  await slow
  const latest = await cachedCollection(env, async () => snapshot('should-not-load'), null)
  assert.deepEqual(latest?.documents, snapshot('b').documents)
  await invalidate(env)
  assert.equal(await env.DB.prepare('SELECT COUNT(*) n FROM doc_pages').first('n'), 0)
})

test('only a signed push for this repository and branch can evict published pages', async (t) => {
  const { env, ctx, jobs } = fixture(t)
  const repository = { full_name: env.REPO }
  const commit = { added: [], removed: ['docs/old.md'], modified: [] }
  const body = { repository, ref: 'refs/heads/main', commits: [commit] }
  const hook = (event: object, key = env.DOCS_WEBHOOK_SECRET!, type = 'push') => {
    const text = JSON.stringify(event)
    const mac = createHmac('sha256', key).update(text).digest('hex')
    return docsWebhook(
      new Request('https://studio.example/hooks/github', {
        method: 'POST',
        body: text,
        headers: {
          'X-Hub-Signature-256': 'sha256=' + mac,
          'X-GitHub-Event': type,
        },
      }),
      env,
      ctx,
    )
  }
  await refreshCache(env, async () => snapshot('a'))
  await assert.rejects(hook(body, 'wrong'), { status: 401 })
  await assert.rejects(hook({ ...body, repository: { full_name: 'other/repo' } }), { status: 403 })
  assert.equal((await hook({ ...body, ref: 'refs/heads/draft' })).status, 204)
  assert.equal((await hook({ ...body, commits: [{ ...commit, removed: ['src/example.md'] }] })).status, 204)
  assert.equal((await hook(body, undefined, 'issues')).status, 204)
  assert.equal(jobs.length, 0)
  assert.equal(await env.DB.prepare('SELECT revision FROM doc_cache').first('revision'), 'a')
  // Hold the background job to inspect eviction before GitHub is re-read.
  const original = env.DB.prepare
  const gate = Promise.withResolvers<void>()
  t.mock.method(env.DB, 'prepare', (sql: string) => {
    if (!sql.startsWith('INSERT INTO doc_cache')) return original.call(env.DB, sql)
    return {
      bind: () => ({
        first: async () => {
          await gate.promise
          return null
        },
      }),
    }
  })
  assert.equal((await hook(body)).status, 202)
  assert.equal(jobs.length, 1)
  assert.equal(await env.DB.prepare('SELECT COUNT(*) n FROM doc_cache').first('n'), 0)
  gate.resolve()
  await Promise.all(jobs)
})
