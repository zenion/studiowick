import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { registerHooks } from 'node:module'
import { test, type TestContext } from 'node:test'
import {
  OAuthMetadataSchema,
  OAuthProtectedResourceMetadataSchema,
} from '@modelcontextprotocol/sdk/shared/auth.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { database } from '../scripts/database.ts'
import { refreshCache } from './doc-cache.ts'
import type { SearchPage } from './search-types.ts'
import type { Cue } from './session-types.ts'
import type { Env } from './shared.ts'

// The real provider, GitHub session lookup and MCP transport run in Node.
// Only Worker's class marker and KV storage need stand-ins for these tests.
const hook = registerHooks({
  resolve(id, context, next) {
    if (id === 'cloudflare:workers') {
      return { shortCircuit: true, url: 'data:text/javascript,export class WorkerEntrypoint {}' }
    }
    return next(id, context)
  },
})
Object.assign(globalThis, { Cloudflare: { compatibilityFlags: { global_fetch_strictly_public: true } } })
const { default: worker } = await import('./oauth.ts')
hook.deregister()

type StoredValue = { value: string; metadata: unknown; expires: number }
function kv(map: Map<string, StoredValue>) {
  function entry(key: string) {
    const item = map.get(key)
    if (item && item.expires <= Date.now()) {
      map.delete(key)
      return undefined
    }
    return item
  }
  return {
    async get(key: string, options: { type: string } | string = '') {
      const value = entry(key)?.value
      if (!value) return null
      return (typeof options === 'string' ? options : options.type) === 'json' ? JSON.parse(value) : value
    },
    async put(key: string, value: string, options: KVNamespacePutOptions = {}) {
      const expires =
        options.expiration !== undefined
          ? Number(options.expiration) * 1000
          : Date.now() + Number(options.expirationTtl ?? Infinity) * 1000
      map.set(key, { value, metadata: options.metadata, expires })
    },
    async delete(key: string) {
      map.delete(key)
    },
    async list({ prefix = '' } = {}) {
      const keys = [...map]
        .filter(([key]) => key.startsWith(prefix) && entry(key))
        .map(([name, v]) => ({ name, metadata: v.metadata }))
      return { keys, list_complete: true }
    },
  } as unknown as KVNamespace
}

const origin = 'https://studio.example'
const uri = 'http://127.0.0.1:33221/callback'
const cookie = '__Host-studio=test-session'
const verifier = 'long-local-client-pkce-code-verifier-not-shared-with-others'
const digest = (value: string) => createHash('sha256').update(value).digest('base64url')
const base = {
  redirect_uri: uri,
  response_type: 'code',
  state: 'client-state',
  code_challenge_method: 'S256',
  code_challenge: digest(verifier),
  resource: origin + '/mcp',
  scope: 'studio:read tasks:write offline_access',
}

type Section = { citations: { url: string }[]; category?: string; takeaway?: string }
type ToolResults = {
  search_workspace: SearchPage & { sessionAccess: boolean; sessionContext?: string }
  read_design_session: { sessionContext: string; nextOffset: number | null } & (
    | { view: 'transcript'; items: (Pick<Cue, 'startMs' | 'speaker'> & { url: string })[] }
    | { view: 'summary'; origin?: string; items: (Section & { text: string })[] }
    | { view: 'topics'; items: (Section & { summaryOffset: number })[] }
    | { view: 'reviews'; items: { myNote?: string }[] }
  )
}

async function toolResult(response: Response) {
  assert.equal(response.status, 200)
  const { result } = (await response.json()) as { result: CallToolResult }
  return result
}

async function setup(t: TestContext) {
  const DB = database()
  t.after(() => DB.close())
  const storage = new Map<string, StoredValue>()
  let handler = worker
  const env: Env & { OAUTH_KV: KVNamespace } = {
    DB,
    ORIGIN: origin,
    OAUTH_KV: kv(storage),
    OWNER_ID: '100',
    REPO: 'test/studio',
    BRANCH: 'main',
    APP_ID: '',
    INSTALLATION_ID: '',
    PRIVATE_KEY: '',
    CLIENT_ID: '',
    CLIENT_SECRET: '',
  }
  await DB.exec("INSERT INTO members(id,login,role) VALUES ('735','morgan','lead'), ('841','jamie','viewer')")
  await DB.prepare("INSERT INTO sessions(hash,memberId,expires,kind) VALUES (?, '735', ?, 'web')")
    .bind(digest('test-session'), Date.now() + 3600000)
    .run()
  // A fresh Worker entry point and bindings reuse only the durable data.
  async function deploy() {
    const url = './oauth.ts?build=' + crypto.randomUUID()
    handler = (await import(url)).default
    env.OAUTH_KV = kv(storage)
  }
  const send = (path: string, init: RequestInit = {}) =>
    handler.fetch(new Request(new URL(path, origin), init), { ...env }, {} as ExecutionContext)
  const register = (redirect = uri) =>
    send('/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: '<client>',
        redirect_uris: [redirect],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    })
  const client = await register()
  const metadata = (await client.json()) as { client_id: string }
  assert.ok(client.ok, JSON.stringify(metadata))
  const client_id = metadata.client_id
  const url = (overrides: Record<string, string> = {}) =>
    '/authorize?' + new URLSearchParams({ ...base, client_id, ...overrides })
  async function consent(overrides: Record<string, string> = {}) {
    const response = await send(url(overrides), { headers: { Cookie: cookie } })
    const html = await response.text()
    assert.equal(response.status, 200, html)
    assert.match(response.headers.get('Content-Security-Policy')!, /frame-ancestors 'none'/)
    assert.equal(response.headers.get('Referrer-Policy'), 'strict-origin')
    const handle = html.match(/name="handle" value="([^"]+)"/)![1]
    const bound = response.headers.get('Set-Cookie')!.split(';')[0]
    function decide(data: Record<string, string> = {}, from = origin, cookies = cookie + '; ' + bound) {
      return send('/authorize', {
        method: 'POST',
        headers: { Cookie: cookies, Origin: from },
        body: new URLSearchParams({ decision: 'allow', handle, ...data }),
      })
    }
    return { html, decide }
  }
  const exchange = (fields: Record<string, string>) =>
    send('/token', {
      method: 'POST',
      body: new URLSearchParams({ client_id, resource: base.resource, ...fields }),
    })
  async function grant(
    data: Record<string, string> = {},
    request: Record<string, string> = {},
    proof = digest(crypto.randomUUID()),
  ) {
    const { decide } = await consent({ ...request, code_challenge: digest(proof) })
    const approved = await decide(data)
    assert.equal(approved.status, 303, await approved.text())
    const callback = new URL(approved.headers.get('Location')!)
    assert.equal(callback.searchParams.get('state'), base.state)
    assert.equal(callback.searchParams.get('iss'), origin)
    assert.ok(callback.href.startsWith(uri + '?'))
    const code = callback.searchParams.get('code')!
    const fields = { grant_type: 'authorization_code', code, code_verifier: proof, redirect_uri: uri }
    const token = await exchange(fields)
    const result = (await token.json()) as { access_token: string; refresh_token?: string; scope: string }
    assert.equal(token.status, 200, JSON.stringify(result))
    return { ...result, fields }
  }
  const tools = (token: string, name?: string, args: Record<string, unknown> = {}) =>
    send('/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: name ? 'tools/call' : 'tools/list',
        params: name ? { name, arguments: args } : undefined,
      }),
    })
  async function call<K extends keyof ToolResults>(token: string, name: K, args: Record<string, unknown>) {
    const result = await toolResult(await tools(token, name, args))
    assert.ok(!result.isError && result.structuredContent, JSON.stringify(result.content))
    return result.structuredContent as ToolResults[K]
  }
  return { env, DB, send, register, url, consent, exchange, grant, tools, deploy, call }
}

async function recording(env: Env) {
  const manifest = {
    id: 'planning',
    version: 1,
    durationMs: 9000,
    recordedAt: '2026-12-16T00:00:00Z',
    title: 'Private meeting',
    speakers: [
      {
        name: 'Morgan',
        discordId: '99844325',
        source: 'source/0.flac',
        chunks: [{ key: 'chunks/0/0.flac', startMs: 0, durationMs: 9000 }],
      },
    ],
  }
  const cues = Array.from({ length: 9 }, (_, i) => ({
    id: 's0p0c' + i,
    speaker: 'Morgan',
    startMs: i * 1000,
    endMs: (i + 1) * 1000,
    text: i === 4 ? 'What about the budget?' : 'Print line ' + i,
  }))
  const cueIds = ['s0p0c4']
  const items = [
    { id: 'generated-1', kind: 'question', area: 'Print', title: 'Print path', detail: 'Check packaging', cueIds },
  ]
  const summary = {
    origin: 'generated',
    overview: 'Print review',
    sections: [
      {
        category: 'Packaging',
        title: 'Print',
        takeaway: 'Review the packaging.',
        body: 'Label changes',
        cueIds,
      },
    ],
  }
  const files = new Map([
    [
      'design-sessions/planning/summary.json',
      JSON.stringify([{ ...items[0], id: 'item-1', detail: 'Obsolete review' }]),
    ],
    ['design-sessions/planning/generated-approved.json', '{}'],
    ['design-sessions/planning/generated.json', JSON.stringify({ summary, items })],
    ['design-sessions/planning/transcript.json', JSON.stringify(cues)],
  ])
  env.SESSION_BUCKET = {
    head: async (key: string) => (files.has(key) ? { size: files.get(key)!.length } : null),
    get: async (key: string) => (files.has(key) ? new Response(files.get(key)) : null),
  } as unknown as R2Bucket
  env.SESSION_REVIEWERS = '735'
  await env.DB.prepare(
    "INSERT INTO design_sessions(id,recordedAt,manifest,total,completed,status) VALUES (?,?,?,1,1,'ready')",
  )
    .bind(manifest.id, manifest.recordedAt, JSON.stringify(manifest))
    .run()
  await env.DB.exec(`
    INSERT INTO design_reviews(sessionId,memberId,itemId,selected,note) VALUES
      ('planning','735','item-1',0,'Obsolete note'),
      ('planning','735','generated-1',1,'Consider the price'),
      ('planning','841','generated-1',0,'Another reviewer');
  `)
}

test('MCP keeps session evidence, dialogue and personal notes opt-in on every search', async (t) => {
  const { env, DB, grant, tools, call } = await setup(t)
  await recording(env)
  await refreshCache(env, async () => ({
    revision: 'published',
    documents: [{ path: 'docs/print.md', title: 'Print', text: '# Print\nControls', sha: '1', status: 'agreed' }],
  }))
  await DB.exec(`INSERT INTO tasks (id,title,source,createdAt,updatedAt,writeKey,createdBy)
    VALUES (1,'Print controls','web','today','today','a','735')`)
  const { access_token } = await grant({ sessions: 'on' })
  const search = (query: string, args: Record<string, unknown> = {}) =>
    call(access_token, 'search_workspace', { query, ...args })
  const sessions = { sources: ['sessions'] }
  const spoken = await search('budget', { ...sessions, includeTranscript: true, speaker: 'Morgan' })
  assert.equal(spoken.results[0].kind, 'transcript')
  assert.match(spoken.sessionContext ?? '', /historical/i)

  // Even on a warm index after an explicit transcript read, ordinary search
  // must not surface any meeting text or count it towards the next page.
  const ordinary = await search('print', { limit: 2 })
  assert.equal(ordinary.sessionAccess, true)
  assert.equal(ordinary.sessionContext, undefined)
  assert.deepEqual(ordinary.results.map((r) => r.kind).sort(), ['document', 'task'])
  assert.equal(ordinary.nextOffset, null)
  for (const query of ['budget', 'price', 'private']) {
    assert.deepEqual((await search(query)).results, [])
  }
  const meeting = await search('private', sessions)
  assert.equal(meeting.results[0].kind, 'session')
  const topics = await search('print', { sources: ['tasks', 'sessions'], limit: 4 })
  assert.match(topics.sessionContext ?? '', /historical/i)
  assert.deepEqual(topics.results.map((r) => r.kind).sort(), ['review', 'summary', 'summary', 'task'])
  assert.equal(topics.nextOffset, null)
  assert.deepEqual((await search('print', { ...sessions, offset: 3 })).results, [])
  assert.deepEqual((await search('budget', { ...sessions, includeNotes: true })).results, [])
  assert.deepEqual((await search('price', { ...sessions, includeTranscript: true })).results, [])
  assert.doesNotMatch(JSON.stringify([ordinary, topics]), /Print line|Consider the price/)
  for (const args of [
    { includeTranscript: true },
    { includeNotes: true },
    { sessionId: 'planning' },
    { speaker: 'Morgan' },
    { ...sessions, speaker: 'Morgan' },
  ]) {
    const response = await tools(access_token, 'search_workspace', { query: 'budget', ...args })
    assert.equal((await toolResult(response)).isError, true)
  }
})

test('private session text requires a separate, eligible opt-in and never implies task writes', async (t) => {
  const { env, DB, consent, grant, tools, call, exchange, deploy } = await setup(t)
  await recording(env)
  const { html } = await consent()
  assert.match(html, /name="sessions"> Allow reading design session/)
  const original = await grant({ write: 'on' })
  const list = await (await tools(original.access_token)).text()
  assert.match(list, /search_workspace/)
  assert.doesNotMatch(list, /read_design_session/)
  const query = { query: 'budget', sources: ['sessions'], includeTranscript: true }
  const denied = await tools(original.access_token, 'search_workspace', query)
  assert.equal((await toolResult(denied)).isError, true)
  const token = await grant({ sessions: 'on', refresh: 'on' })
  const allowed = await (await tools(token.access_token)).text()
  assert.match(allowed, /read_design_session/)
  assert.doesNotMatch(allowed, /create_task|update_task/)
  await deploy()
  const response = await exchange({ grant_type: 'refresh_token', refresh_token: token.refresh_token! })
  const { access_token } = (await response.json()) as { access_token: string }
  const hits = await call(access_token, 'search_workspace', query)
  assert.equal(hits.sessionAccess, true)
  assert.equal(hits.results.length, 1)
  const { id: sessionId, cueId, url } = hits.results[0]
  assert.equal(url, origin + '/#/sessions/planning?cue=s0p0c4')
  const around = await call(access_token, 'read_design_session', {
    sessionId,
    view: 'transcript',
    cueId,
    limit: 3,
  })
  assert.equal(around.view, 'transcript')
  assert.match(around.sessionContext, /historical/i)
  assert.deepEqual(
    around.items.map((row) => row.startMs),
    [3000, 4000, 5000],
  )
  assert.equal(around.items[1].speaker, 'Morgan')
  assert.equal(around.items[1].url, url)
  assert.equal(around.nextOffset, 6)
  const next = await call(access_token, 'read_design_session', {
    sessionId,
    view: 'transcript',
    offset: around.nextOffset,
  })
  assert.equal(next.view, 'transcript')
  assert.equal(next.items[0].startMs, 6000)
  assert.equal(next.nextOffset, null)
  const summary = await call(access_token, 'read_design_session', { sessionId })
  assert.equal(summary.view, 'summary')
  assert.match(summary.sessionContext, /historical/i)
  assert.equal(summary.origin, 'generated')
  assert.equal(summary.items[0].citations[0].url, url)
  const outline = await call(access_token, 'read_design_session', { sessionId, view: 'topics' })
  assert.equal(outline.view, 'topics')
  assert.equal(outline.items[0].category, 'Packaging')
  assert.equal(outline.items[0].takeaway, 'Review the packaging.')
  assert.equal(outline.items[0].summaryOffset, 0)
  assert.equal(outline.items[0].citations[0].url, url)
  assert.doesNotMatch(JSON.stringify(outline), /Label changes|budget|Print line|Consider the price/)
  assert.equal(summary.items[0].text, 'Label changes')
  assert.equal(summary.items[0].takeaway, outline.items[0].takeaway)
  const reviews = await call(access_token, 'read_design_session', { sessionId, view: 'reviews' })
  assert.equal(reviews.view, 'reviews')
  assert.match(reviews.sessionContext, /historical/i)
  assert.equal(reviews.items[0].myNote, undefined)
  assert.doesNotMatch(JSON.stringify([summary, reviews]), /budget|Print line|Consider the price/)
  const annotated = await call(access_token, 'read_design_session', {
    sessionId,
    view: 'reviews',
    includeNotes: true,
  })
  assert.equal(annotated.view, 'reviews')
  assert.equal(annotated.items[0].myNote, 'Consider the price')
  const withNotes = { sessionId, sources: ['sessions'], includeNotes: true }
  const note = await call(access_token, 'search_workspace', { ...withNotes, query: 'price' })
  assert.equal(note.results.length, 1)
  assert.equal(note.results[0].kind, 'note')
  assert.equal(note.results[0].url, url)
  for (const query of ['Obsolete', 'Another', '99844325']) {
    const hidden = await call(access_token, 'search_workspace', { ...withNotes, includeTranscript: true, query })
    assert.deepEqual(hidden.results, [])
  }
  assert.doesNotMatch(
    JSON.stringify([hits, around, summary, reviews, annotated]),
    /Obsolete|Another reviewer|99844325|canDelete|\.flac|\.m4a|audio\b/,
  )
  for (const args of [
    { sessionId, limit: 999 },
    { sessionId, includeNotes: true },
    { sessionId, cueId },
    { sessionId, view: 'reviews', cueId },
    { sessionId, view: 'transcript', cueId, offset: 1 },
    { sessionId, view: 'transcript', cueId: 's0p0c60' },
    { sessionId: 'planning/audio' },
    { sessionId: '../planning' },
  ]) {
    const response = await tools(access_token, 'read_design_session', args)
    assert.equal((await toolResult(response)).isError, true)
  }
  await DB.exec("INSERT INTO design_session_deletions(id) VALUES ('planning')")
  const deleted = await tools(access_token, 'read_design_session', { sessionId })
  assert.equal((await toolResult(deleted)).isError, true)
  assert.deepEqual((await call(access_token, 'search_workspace', query)).results, [])
  await DB.exec("UPDATE members SET role='viewer' WHERE id='735'")
  assert.doesNotMatch(await (await tools(access_token)).text(), /read_design_session/)
  assert.doesNotMatch((await consent()).html, /name="sessions"/)
})

test('an old or ineligible grant cannot pick up private session access after an invitation', async (t) => {
  const { env, consent, grant, tools } = await setup(t)
  assert.doesNotMatch((await consent()).html, /name="sessions"/)
  const first = await grant({ sessions: 'on' })
  await recording(env)
  assert.doesNotMatch(await (await tools(first.access_token)).text(), /read_design_session/)
  const approved = await grant({ sessions: 'on' }, { scope: 'studio:read' })
  assert.match(await (await tools(approved.access_token)).text(), /read_design_session/)
  env.SESSION_REVIEWERS = ''
  assert.doesNotMatch(await (await tools(approved.access_token)).text(), /read_design_session/)
})

test('an owner can search on a read-only grant and reconnect without private text', async (t) => {
  const { env, DB, grant, tools, call } = await setup(t)
  await recording(env)
  env.OWNER_ID = '735'
  env.SESSION_REVIEWERS = ''
  await DB.exec("UPDATE members SET role='owner' WHERE id='735'")
  const token = await grant({ sessions: 'on' }, { scope: 'studio:read' })
  assert.doesNotMatch(await (await tools(token.access_token)).text(), /create_task|update_task/)
  const query = { query: 'budget', sessionId: 'planning', sources: ['sessions'], includeTranscript: true }
  const hits = await call(token.access_token, 'search_workspace', query)
  assert.equal(hits.results[0].cueId, 's0p0c4')
  const replacement = await grant({ write: 'on' })
  assert.equal((await tools(token.access_token)).status, 401)
  assert.doesNotMatch(await (await tools(replacement.access_token)).text(), /read_design_session/)
  const denied = await tools(replacement.access_token, 'search_workspace', query)
  assert.equal((await toolResult(denied)).isError, true)
  const mixed = await call(replacement.access_token, 'search_workspace', {
    query: 'print',
    sources: ['tasks', 'sessions'],
  })
  assert.equal(mixed.sessionAccess, false)
  assert.deepEqual(mixed.results, [])
  assert.equal(mixed.nextOffset, null)
})

test('a fresh Worker accepts the old MCP token and refreshes it without a browser session', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { DB, deploy, grant, tools, exchange } = await setup(t)
  const first = await grant({ write: 'on', refresh: 'on' })
  await DB.exec("DELETE FROM sessions WHERE kind='web'")
  await deploy()
  assert.match(await (await tools(first.access_token)).text(), /create_task/)
  t.mock.timers.tick(31 * 60 * 1000)
  assert.equal((await tools(first.access_token)).status, 401)
  const refresh = await exchange({ grant_type: 'refresh_token', refresh_token: first.refresh_token! })
  assert.equal(refresh.status, 200)
  const next = (await refresh.json()) as { access_token: string; refresh_token: string; scope: string }
  assert.ok(next.refresh_token && next.refresh_token !== first.refresh_token)
  assert.equal(next.scope, first.scope)
  await deploy()
  assert.match(await (await tools(next.access_token)).text(), /create_task/)
  assert.equal(await DB.prepare('SELECT COUNT(*) AS n FROM activity').first('n'), 1)
  t.mock.timers.tick(30 * 86400 * 1000)
  assert.equal((await exchange({ grant_type: 'refresh_token', refresh_token: next.refresh_token })).status, 400)
})

test('approving a second window of the same sign-in cannot replace the connected client', async (t) => {
  const { DB, grant, consent, deploy, tools, exchange } = await setup(t)
  const otherWindow = await consent()
  const current = await grant({ write: 'on', refresh: 'on' }, {}, verifier)
  await deploy()
  const duplicate = await otherWindow.decide({ write: 'on', refresh: 'on' })
  assert.equal(duplicate.status, 409)
  assert.equal(duplicate.headers.get('Location'), null)
  assert.equal(await DB.prepare('SELECT COUNT(*) AS n FROM activity').first('n'), 1)
  assert.match(await (await tools(current.access_token)).text(), /create_task/)
  const refreshed = await exchange({ grant_type: 'refresh_token', refresh_token: current.refresh_token! })
  assert.equal(refreshed.status, 200)
  const { access_token } = (await refreshed.json()) as { access_token: string }
  // A deliberate fresh sign-in with reduced scopes still replaces the old grant.
  const replacement = await grant()
  assert.equal((await tools(access_token)).status, 401)
  assert.doesNotMatch(await (await tools(replacement.access_token)).text(), /create_task/)
})

test('hosted MCP requires bearer auth, advertises public discovery and rejects off-origin callbacks', async (t) => {
  const { send, register, url } = await setup(t)
  assert.equal((await send('/api/team')).status, 401)
  assert.equal((await send('/api/team', { headers: { Cookie: cookie } })).status, 200)
  assert.equal((await send('/auth/logout', { method: 'POST', headers: { Cookie: cookie } })).status, 403)
  assert.equal((await send('/mcp/extra')).status, 404)
  assert.equal((await send('https://alternate.example/.well-known/oauth-authorization-server')).status, 403)
  assert.equal((await send('http://studio.example/register')).status, 403)
  const denied = await send('/mcp', { method: 'POST', headers: { Cookie: cookie } })
  assert.equal(denied.status, 401)
  const discovery = denied.headers.get('WWW-Authenticate')!.match(/resource_metadata="([^"]+)"/)![1]
  const metadata = OAuthProtectedResourceMetadataSchema.parse(await (await send(discovery)).json())
  assert.equal(metadata.resource, origin + '/mcp')
  assert.deepEqual(metadata.authorization_servers, [origin])
  const issuer = OAuthMetadataSchema.parse(await (await send('/.well-known/oauth-authorization-server')).json())
  assert.equal(issuer.authorization_endpoint, origin + '/authorize')
  assert.equal(issuer.registration_endpoint, origin + '/register')
  assert.equal(issuer.token_endpoint, origin + '/token')
  assert.ok(issuer.code_challenge_methods_supported?.includes('S256'))
  assert.equal(issuer.client_id_metadata_document_supported, true)
  assert.equal((await register('https://example.net/callback')).status, 400)
  assert.ok((await register('https://chatgpt.com/connector_platform_oauth_redirect')).ok)
  const login = new URL((await send(url())).headers.get('Location')!)
  assert.equal(login.pathname, '/auth/github')
  assert.equal(login.searchParams.get('next'), url())
  const invalid = await send(url({ code_challenge_method: 'plain' }), { headers: { Cookie: cookie } })
  assert.equal(invalid.status, 400)
  const disallowed: Record<string, string>[] = [{ resource: 'https://elsewhere.example/mcp' }, { scope: 'admin' }]
  for (const change of disallowed) {
    assert.equal((await send(url(change), { headers: { Cookie: cookie } })).status, 400)
  }
})

test('explicit, browser-bound consent escapes untrusted names and can be declined', async (t) => {
  const { consent, DB } = await setup(t)
  const { html, decide } = await consent()
  assert.doesNotMatch(html, /<client>/)
  assert.match(html, /127\.0\.0\.1/)
  assert.equal((await decide({}, 'https://third.example')).status, 403)
  assert.equal((await decide({}, origin, cookie)).status, 400)
  const denied = await decide({ decision: 'deny' })
  assert.equal(new URL(denied.headers.get('Location')!).searchParams.get('error'), 'access_denied')
  assert.equal((await decide()).status, 400)
  const switched = await consent()
  await DB.exec("UPDATE sessions SET memberId='841'")
  assert.equal((await switched.decide()).status, 403)
})

test('read-only grant gives no write tools or refresh token, even when a client requests fewer scopes', async (t) => {
  const { grant, tools, exchange } = await setup(t)
  const token = await grant({ write: 'on', refresh: 'on' }, { scope: 'studio:read' })
  assert.equal(token.scope, 'studio:read')
  assert.equal(token.refresh_token, undefined)
  const result = await tools(token.access_token)
  assert.equal(result.status, 200)
  const body = await result.text()
  assert.match(body, /list_tasks/)
  assert.doesNotMatch(body, /create_task|update_task/)
  assert.equal((await exchange(token.fields)).status, 400)
  assert.equal((await tools(token.access_token)).status, 401)
})

test('task grant follows demotion immediately and cannot survive removal and re-invitation', async (t) => {
  const { grant, tools, exchange, DB } = await setup(t)
  const token = await grant({ write: 'on', refresh: 'on' })
  assert.ok(token.refresh_token)
  assert.match(await (await tools(token.access_token)).text(), /create_task/)
  await DB.exec("UPDATE members SET role='viewer' WHERE id='735'")
  assert.doesNotMatch(await (await tools(token.access_token)).text(), /create_task/)
  await DB.exec(
    "DELETE FROM members WHERE id='735'; INSERT INTO members(id,login,role) VALUES ('735','morgan','lead')",
  )
  assert.equal((await tools(token.access_token)).status, 403)
  const response = await exchange({ grant_type: 'refresh_token', refresh_token: token.refresh_token })
  assert.equal(response.status, 400)
  assert.match(await response.text(), /invalid_grant/)
})

test('narrow refresh tokens cannot acquire task writes and a viewer cannot grant them', async (t) => {
  const { grant, tools, exchange, DB, consent } = await setup(t)
  const token = await grant({ refresh: 'on' })
  const response = await exchange({
    grant_type: 'refresh_token',
    refresh_token: token.refresh_token!,
    scope: 'studio:read',
  })
  assert.equal(response.status, 200)
  const refreshed = (await response.json()) as { scope: string; access_token: string }
  assert.equal(refreshed.scope, 'studio:read')
  assert.doesNotMatch(await (await tools(refreshed.access_token)).text(), /create_task/)
  await DB.exec("UPDATE members SET role='viewer' WHERE id='735'")
  assert.doesNotMatch((await consent()).html, /name="write"/)
  const viewer = await grant({ write: 'on' })
  assert.equal(viewer.scope, 'studio:read')
})
