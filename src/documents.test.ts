import assert from 'node:assert/strict'
import { generateKeyPairSync, verify } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { database } from '../scripts/database.ts'
import { documents, loadCollection } from './documents.ts'
import type { DocumentChange, DocumentCommit, Env, Member } from './shared.ts'

type Page = Awaited<ReturnType<typeof loadCollection>>['documents'][number]
type Responses = {
  doc: Page
  docs: { revision: string; documents: (Omit<Page, 'text'> & { text?: string })[] }
  'docs/recent': { revision: string; changes: DocumentChange[] }
  history: { history: DocumentCommit[] }
}

const lead: Member = { id: '2', login: 'lead', role: 'lead' }
const owner: Member = { id: '4', login: 'owner', role: 'owner' }
const contributor: Member = { id: '1', login: 'designer', role: 'contributor' }
const viewer: Member = { id: '3', login: 'reader', role: 'viewer' }
const doc = 'docs/design/branding.md'
const original = '# Branding\n<!-- status: playtesting -->\n\nFirst draft.\n'
const revised = original.replace('First draft.', 'Check the exported palette.')
const index = '<!-- studiowick:v1 -->\n# Studio'

function setup(t: TestContext) {
  const DB = database()
  t.after(() => DB.close())
  const files = new Map([
    [doc, original],
    ['docs/index.md', index],
    ['docs/art.jpg', 'jpeg'],
  ])
  const env: Env = {
    DB,
    REPO: 'example/studio',
    BRANCH: 'main',
    APP_ID: '31',
    INSTALLATION_ID: '47',
    PRIVATE_KEY: '',
    CLIENT_ID: '',
    CLIENT_SECRET: '',
    OWNER_ID: '',
    ORIGIN: 'https://studio.example',
    LOCAL_DOCS: {
      list: async () => [...files.keys()],
      read: async (path) => (files.has(path) ? new TextEncoder().encode(files.get(path)) : null),
      history: async () => [{ sha: '123', author: 'editor', message: 'Edit', at: '2026-12-01' }],
    },
  }
  function call(path: string, input?: object, actor: Member = lead, method = 'PUT') {
    return documents(
      new Request(
        env.ORIGIN + '/api/' + path,
        !input
          ? {}
          : {
              method,
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(input),
            },
      ),
      env,
      actor,
    )
  }
  async function api<K extends keyof Responses>(path: K, query = '', actor?: Member) {
    const response = await call(query ? path + '?' + query : path, undefined, actor)
    return response.json<Responses[K]>()
  }
  return { env, files, api, call }
}

test('preview lists live documents, history and safe media only', async (t) => {
  const { api, call, files } = setup(t)
  for (const bad of [
    'docs/../../README.md',
    'docs/.env.md',
    'docs/test.svg',
    'docs/assets\\..\\README.md',
    'docs/con.md',
    'docs/../../server/secret.png',
    'docs/secret.js',
    'docs/hidden./a.md',
    'docs/CON .md/..',
  ]) {
    files.set(bad, '<script/>')
    await assert.rejects(call('doc?path=' + encodeURIComponent(bad)), { status: 400 })
    await assert.rejects(call('asset?path=' + encodeURIComponent(bad)), { status: 400 })
  }
  const list = await api('docs', 'include=text', viewer)
  assert.equal(list.documents.length, 2)
  const { sha, path, title, status, text } = list.documents[0]
  assert.deepEqual(
    { path, title, status, text },
    { path: doc, title: 'Branding', status: 'playtesting', text: original },
  )
  assert.equal(sha, (await api('doc', 'path=' + doc)).sha)
  assert.equal((await api('history', 'path=' + doc)).history[0].message, 'Edit')
  assert.equal((await call('asset?path=docs/art.jpg')).headers.get('Content-Type'), 'image/jpeg')
  files.set(doc, revised)
  assert.notEqual((await api('doc', 'path=' + doc)).sha, sha)
})

test('every preview role can read documents but cannot modify the checkout', async (t) => {
  const { api, call, files, env } = setup(t)
  const { sha } = await api('doc', 'path=' + doc)
  const request = { path: doc, text: revised, sha }
  for (const actor of [viewer, contributor, lead, owner]) {
    assert.equal((await api('doc', 'path=' + doc, actor)).text, original)
    for (const method of ['PUT', 'POST', 'PATCH', 'DELETE'])
      await assert.rejects(call('doc', request, actor, method), { status: 404 })
  }
  assert.equal(files.get(doc), original)
  assert.equal(await env.DB.prepare('SELECT COUNT(*) AS n FROM activity').first('n'), 0)
})

test('the preview reads checkout changes even when the client has the previous local revision', async (t) => {
  const { api, files } = setup(t)
  const first = await api('docs', 'include=text')
  files.set(doc, revised)
  const current = await api('docs', 'include=text&revision=' + first.revision)
  assert.equal(current.documents[0].text, revised)
  assert.notEqual(current.documents[0].sha, first.documents[0].sha)
})

test('the preview only looks up changes for current, safe Markdown pages', async (t) => {
  const { api, files, env } = setup(t)
  files.set('docs/archive/old.md', '# Retired')
  files.set('docs/.hidden.md', '# Private')
  const change = { sha: 'abc', at: '2026-12-01', message: 'Revise branding', paths: [doc] }
  env.LOCAL_DOCS!.recent = async (paths, limit) => {
    assert.deepEqual(paths, [doc, 'docs/index.md'])
    assert.equal(limit, 6)
    return [change]
  }
  assert.deepEqual(await api('docs/recent', 'path=README.md'), { revision: 'local', changes: [change] })
})

function hosted(t: TestContext) {
  const app = setup(t)
  delete app.env.LOCAL_DOCS
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 })
  app.env.PRIVATE_KEY = String(keys.privateKey.export({ type: 'pkcs1', format: 'pem' }))
  const current = {
    published: false,
    latest: 'original',
    scopes: new Set<string>(),
    library: 0,
    batches: 0,
    historyUnavailable: false,
  }
  const blobs = new Map([
    ['old', '# Previous project'],
    ['index', index],
    ['original', original],
    ['other', '# Someone else'],
  ])
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input)
    assert.equal(url.origin, 'https://api.github.com')
    const token = new Headers(init.headers).get('Authorization')!.slice(7)
    const data = init.body && JSON.parse(init.body as string)
    const json = Response.json.bind(Response)
    if (url.pathname === '/app/installations/47/access_tokens') {
      const [header, claims, signature] = token.split('.')
      assert.ok(
        verify('sha256', Buffer.from(header + '.' + claims), keys.publicKey, Buffer.from(signature, 'base64url')),
      )
      assert.deepEqual(data.repositories, ['studio'])
      assert.deepEqual(data.permissions, { contents: 'read' })
      current.scopes.add(data.permissions.contents)
      return json({ token: data.permissions.contents, expires_at: new Date(Date.now() + 3600000).toISOString() })
    }
    if (url.pathname === '/graphql') {
      assert.equal(token, 'read')
      assert.deepEqual(data.variables, { owner: 'example', name: 'studio' })
      current.batches++
      const query: string = data.query
      if (query.includes('history(')) {
        assert.match(query, /object\(oid:"published"\)/)
        assert.deepEqual(
          Array.from(query.matchAll(/path:"([^"]+)"/g), (m) => m[1]),
          ['docs/index.md', doc],
        )
        if (current.historyUnavailable) return json({ errors: [{ message: 'Unavailable' }] })
        const commit = (day: number) => ({
          oid: String(day),
          committedDate: `2026-12-0${day}T00:00:00Z`,
          message: `Edit ${day}\n\nCommit body`,
        })
        const object = { p0: { nodes: [6, 4, 3, 1].map(commit) }, p1: { nodes: [7, 6, 5, 2].map(commit) } }
        return json({ data: { repository: { object } } })
      }
      const repository: Record<string, object> = {}
      for (const [, alias, sha] of query.matchAll(/(f\d+):object\(oid:"(\w+)"\)/g)) {
        repository[alias] = { text: blobs.get(sha) || '# Doc ' + sha, isTruncated: false }
      }
      return json({ data: { repository } })
    }
    assert.equal(token, 'read')
    assert.equal(init.method, 'GET')
    const path = url.pathname.replace(/^\/repos\/example\/studio/, '')
    if (path.startsWith('/git/blobs/')) {
      assert.equal(new Headers(init.headers).get('Accept'), 'application/vnd.github.raw+json')
      if (path.endsWith('/mp4')) {
        const bytes = new Uint8Array(1048579)
        bytes.set([0, 1, 255], 1048576)
        return new Response(bytes)
      }
      const blob = blobs.get(path.split('/').pop()!)
      assert.notEqual(blob, undefined)
      return new Response(blob)
    }
    const entry = (path: string, sha: string, mode = '100644') => ({ type: 'blob', mode, path, sha })
    switch (init.method + ' ' + path) {
      case 'GET /git/ref/heads/main':
        return json({ object: { sha: 'published' } })
      case 'GET /git/trees/published':
        return json({ sha: 'root', tree: [{ path: 'docs', type: 'tree', sha: 'folder' }] })
      case 'GET /git/trees/folder':
        return json({
          tree: [
            entry('index.md', current.published ? 'index' : 'old'),
            entry('design/branding.md', current.latest),
            entry('secret.md', 'other', '120000'),
            entry('media/reel.mp4', 'mp4'),
            ...Array.from({ length: current.library }, (_, i) => entry('guides/guide-' + i + '.md', 'guide' + i)),
          ],
        })
      case 'GET /commits':
        assert.equal(url.searchParams.get('path'), doc)
        assert.equal(url.searchParams.get('sha'), 'published')
        return json([
          {
            sha: '123',
            author: { login: 'editor' },
            commit: {
              author: { date: '2026-12-03T00:00:00Z' },
              message: 'Edit design\n\nDetails',
            },
          },
        ])
      default:
        throw new Error('Unexpected GitHub operation ' + path)
    }
  })
  return { ...app, current }
}

test('hosted documents require the publication marker and read-only GitHub permissions', async (t) => {
  const { api, call, current, env } = hosted(t)
  await assert.rejects(call('docs'), { status: 503 })
  current.published = true
  const list = await api('docs')
  assert.equal(list.revision, 'folder')
  assert.equal(list.documents.length, 2)
  assert.equal(list.documents[0].text, undefined)
  assert.equal((await api('history', 'path=' + doc)).history[0].message, 'Edit design')
  await assert.rejects(call('doc?path=docs/secret.md'), { status: 404 })
  for (const actor of [viewer, contributor, lead, owner]) {
    await assert.rejects(call('doc', { path: doc, sha: 'original', text: revised }, actor), { status: 404 })
  }
  assert.deepEqual([...current.scopes], ['read'])
  assert.equal(await env.DB.prepare('SELECT COUNT(*) AS n FROM activity').first('n'), 0)
})

test('recent changes batch the published paths and group the six newest commits', async (t) => {
  const { api, call, current } = hosted(t)
  await assert.rejects(call('docs/recent'), { status: 503 })
  assert.equal(current.batches, 0)
  current.published = true
  const { revision, changes } = await api('docs/recent', 'sha=other&path=README.md', viewer)
  assert.equal(revision, 'folder')
  assert.equal(current.batches, 1)
  assert.deepEqual(
    changes.map((c) => c.sha),
    ['7', '6', '5', '4', '3', '2'],
  )
  assert.deepEqual(changes[1], {
    sha: '6',
    at: '2026-12-06T00:00:00Z',
    message: 'Edit 6',
    paths: ['docs/index.md', doc],
  })
})

test('unavailable Git history does not block reading the published library', async (t) => {
  const { api, call, current } = hosted(t)
  current.published = true
  current.historyUnavailable = true
  await assert.rejects(call('docs/recent'), { status: 502 })
  assert.equal((await api('docs', 'include=text')).documents[0].text, original)
})

test('private media uses the raw blob endpoint and supports seeking past one MiB', async (t) => {
  const { env, current } = hosted(t)
  current.published = true
  async function read(range: string) {
    return documents(
      new Request(env.ORIGIN + '/api/asset?path=docs/media/reel.mp4', {
        headers: { Range: range },
      }),
      env,
      viewer,
    )
  }
  const resp = await read('bytes=1048576-1048578')
  assert.equal(resp.status, 206)
  assert.equal(resp.headers.get('Content-Range'), 'bytes 1048576-1048578/1048579')
  assert.deepEqual([...new Uint8Array(await resp.arrayBuffer())], [0, 1, 255])
  assert.equal((await read('bytes=1200000-')).status, 416)
})

test('cold hosted lookup batches GitHub requests and reuses unchanged blobs', async (t) => {
  const { env, current } = hosted(t)
  current.published = true
  current.library = 58
  const first = await loadCollection(env)
  assert.equal(first.documents.length, 60)
  assert.equal(first.documents.find((d) => d.path === 'docs/guides/guide-5.md')?.text, '# Doc guide5')
  assert.equal(current.batches, 5)
  current.latest = 'other'
  assert.equal((await loadCollection(env)).documents[0].text, '# Someone else')
  assert.equal(current.batches, 5)
})
