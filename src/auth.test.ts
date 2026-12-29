import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { database } from '../scripts/database.ts'
import { findMember } from './auth.ts'
import { route } from './router.ts'
import type { Env } from './shared.ts'

const origin = 'https://studio.example'
const privateKey = String(
  generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs1' }),
)
const digest = (value: string) => createHash('sha256').update(value).digest('base64url')
const users = {
  lead: { id: 38, login: 'lead', type: 'User' },
  creator: { id: 40, login: 'creator', type: 'User' },
  outside: { id: 41, login: 'outside', type: 'User' },
  renamed: { id: 38, login: 'renamed', type: 'User' },
  recycled: { id: 99, login: 'lead', type: 'User' },
  organization: { id: 37, login: 'organization', type: 'Organization' },
}
const hashFromCookie = (cookie: string) => digest(cookie.slice(cookie.indexOf('=') + 1))

function setup(t: TestContext) {
  const DB = database()
  t.after(() => DB.close())
  const env: Env = {
    DB,
    ORIGIN: origin,
    REPO: 'test/studio',
    BRANCH: 'main',
    CLIENT_ID: 'test-id',
    CLIENT_SECRET: 'test-secret',
    OWNER_ID: '40',
    APP_ID: '1',
    INSTALLATION_ID: '77',
    PRIVATE_KEY: privateKey,
    ASSETS: {
      async fetch() {
        return new Response('sign-in shell')
      },
    },
  }
  const calls: string[] = []
  const challenges = new Map<string, string>()
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input)
    calls.push(url.pathname)
    assert.equal(init.redirect, 'manual')
    const token = new Headers(init.headers).get('Authorization')
    if (url.pathname === '/login/oauth/access_token') {
      assert.equal(url.origin, 'https://github.com')
      assert.equal(init.method, 'POST')
      const params = new URLSearchParams(String(init.body))
      assert.equal(params.get('client_id'), env.CLIENT_ID)
      assert.equal(params.get('client_secret'), env.CLIENT_SECRET)
      assert.equal(params.get('redirect_uri'), origin + '/auth/callback')
      const code = params.get('code')!
      assert.equal(digest(params.get('code_verifier')!), challenges.get(code))
      if (code === 'redirect') return Response.redirect('https://other.example/')
      if (code === 'denied') return Response.json({ error: 'access_denied' })
      return Response.json({ access_token: 'test-' + code })
    }
    assert.equal(url.origin, 'https://api.github.com')
    if (url.pathname === '/user' || url.pathname.startsWith('/users/')) {
      const lookup = url.pathname.startsWith('/users/')
      if (lookup) assert.equal(token, 'Bearer installation')
      else assert.ok(token?.startsWith('Bearer test-'))
      if (url.pathname === '/users/limited')
        return new Response(null, { status: 403, headers: { 'X-RateLimit-Remaining': '0' } })
      if (url.pathname === '/users/throttled') return new Response(null, { status: 429 })
      if (url.pathname === '/users/unavailable') return new Response(null, { status: 503 })
      const key = (lookup ? url.pathname.slice(7).toLowerCase() : token!.slice(12)) as keyof typeof users
      return users[key] ? Response.json(users[key]) : new Response(null, { status: 404 })
    }
    if (url.pathname === '/app/installations/77/access_tokens') {
      assert.deepEqual(JSON.parse(String(init.body)), {
        repositories: ['studio'],
        permissions: { contents: 'read' },
      })
      return Response.json({ token: 'installation', expires_at: new Date(Date.now() + 3600000).toISOString() })
    }
    assert.equal(token, 'Bearer installation')
    assert.equal(init.method, 'GET')
    const path = url.pathname.slice('/repos/test/studio'.length)
    if (path === '/git/ref/heads/main') return Response.json({ object: { sha: 'commit' } })
    if (path === '/git/trees/commit') return Response.json({ tree: [{ path: 'docs', type: 'tree', sha: 'docs' }] })
    if (path === '/git/trees/docs')
      return Response.json({ tree: [{ path: 'index.md', type: 'blob', mode: '100644', sha: 'index' }] })
    if (path === '/git/blobs/index') return new Response('<!-- studiowick:v1 -->\n# Studiowick')
    throw Error('Unexpected mocked GitHub route ' + url.pathname)
  })
  const send = (path: string, cookie = '', init: RequestInit = {}) =>
    route(new Request(new URL(path, origin), { ...init, headers: { Cookie: cookie, ...init.headers } }), env)
  const write = (path: string, cookie: string, data: object, method = 'POST', from = origin) =>
    send(path, cookie, {
      method,
      body: JSON.stringify(data),
      headers: { Origin: from, 'Content-Type': 'application/json' },
    })
  async function begin(code: string, next = '/') {
    const first = await send('/auth/github?next=' + encodeURIComponent(next))
    assert.equal(first.status, 303)
    const url = new URL(first.headers.get('Location')!)
    assert.equal(url.origin + url.pathname, 'https://github.com/login/oauth/authorize')
    assert.equal(url.searchParams.get('redirect_uri'), origin + '/auth/callback')
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(url.searchParams.get('scope'), null)
    assert.equal(url.searchParams.has('client_secret'), false)
    challenges.set(code, url.searchParams.get('code_challenge')!)
    const state = url.searchParams.get('state')!
    const cookie = first.headers.get('Set-Cookie')!.split(';')[0]
    assert.equal(cookie, '__Host-login=' + state)
    const callback = '/auth/callback?' + new URLSearchParams({ code, state })
    return { state, cookie, callback }
  }
  async function login(code: string, next = '/') {
    const flow = await begin(code, next)
    const response = await send(flow.callback, flow.cookie)
    assert.equal(response.status, 303)
    assert.equal(response.headers.get('Location'), next)
    const issued = response.headers.getSetCookie().find((c) => c.startsWith('__Host-studio='))!
    for (const attribute of ['HttpOnly', 'Path=/', 'Secure', 'SameSite=Lax']) assert.ok(issued.includes(attribute))
    return issued.split(';')[0]
  }
  return { env, DB, send, write, begin, login, calls }
}

const discordPath = '/api/discord/interactions'
const discordHeaders = {
  'content-type': 'application/json',
  'x-signature-ed25519': 'ab'.repeat(64),
  'x-signature-timestamp': '1800000000',
}

test('the Discord route preserves signed bytes and isolates the binding from browser credentials', async (t) => {
  const { env, send } = setup(t)
  const requests: Request[] = []
  env.RECORDER = {
    async fetch(input, init) {
      requests.push(new Request(input, init))
      return Response.json({ type: 1 }, { headers: { 'Set-Cookie': 'private=1', 'X-Private': 'hidden' } })
    },
  }
  const body = ' { "type" : 1, "title": "🛰️" }\r\n'
  const response = await send(discordPath, '__Host-studio=private', {
    method: 'POST',
    body,
    headers: {
      ...discordHeaders,
      'content-type': 'application/json; charset=utf-8',
      Authorization: 'Bearer private',
      'X-Forwarded-Host': 'other.example',
    },
  })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { type: 1 })
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.equal(response.headers.get('set-cookie'), null)
  assert.equal(response.headers.get('x-private'), null)
  assert.equal(requests.length, 1)
  const forwarded = requests[0]
  assert.equal(forwarded.method, 'POST')
  assert.equal(forwarded.redirect, 'manual')
  assert.equal(forwarded.url, 'https://recorder/interactions')
  assert.deepEqual(Object.fromEntries(forwarded.headers), discordHeaders)
  assert.equal(await forwarded.text(), body)
})

test('Discord receives the private confirmation button intact before recording', async (t) => {
  const { env, send } = setup(t)
  const button = { type: 2, style: 1, label: 'Confirm recording', custom_id: 'studio:confirm:test' }
  const prompt = { type: 4, data: { flags: 64, components: [{ type: 1, components: [button] }] } }
  env.RECORDER = { fetch: async () => Response.json(prompt) }
  const result = await send(discordPath, '', { method: 'POST', headers: discordHeaders, body: '{"type":2}' })
  assert.equal(result.status, 200)
  assert.equal(result.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(await result.json(), prompt)
})

test('only exact bounded Discord POSTs reach the binding, never recorder controls or local previews', async (t) => {
  const { env, send } = setup(t)
  const post = { method: 'POST', headers: discordHeaders, body: '{}' }
  assert.equal((await send(discordPath, '', post)).status, 404)
  let calls = 0
  env.RECORDER = {
    async fetch() {
      calls++
      return Response.json({ type: 1 })
    },
  }
  for (const method of ['GET', 'HEAD', 'PUT', 'PATCH', 'OPTIONS'])
    assert.equal((await send(discordPath, '', { method, headers: discordHeaders })).status, 404)
  for (const path of [
    discordPath + '?',
    discordPath + '?action=wake',
    discordPath + '/',
    discordPath + '/wake',
    'https://other.example' + discordPath,
    '/api/design-sessions/recorder/wake',
    '/api/design-sessions/recorder/sleep',
  ]) {
    const result = await send(path, '', post)
    assert.ok([403, 404].includes(result.status), path)
    assert.match(result.headers.get('cache-control')!, /no-store/)
  }
  const modified = (extra: Record<string, string>) =>
    send(discordPath, '', { ...post, headers: { ...discordHeaders, ...extra } })
  assert.equal((await modified({ 'x-signature-ed25519': '' })).status, 401)
  assert.equal((await modified({ 'x-signature-timestamp': 'bad' })).status, 401)
  assert.equal((await modified({ 'content-type': 'text/plain' })).status, 415)
  assert.equal((await modified({ 'content-length': '65537' })).status, 413)
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(65536))
      controller.enqueue(Uint8Array.of(1))
      controller.close()
    },
  })
  const streamed = { ...post, body, duplex: 'half' }
  assert.equal((await send(discordPath, '', streamed)).status, 413)
  env.LOCAL_DOCS = { list: async () => [], read: async () => null }
  assert.equal((await send(discordPath, '', post)).status, 404)
  assert.equal(calls, 0)
})

test('Discord receives signature failures without private service details or redirects', async (t) => {
  const { env, send } = setup(t)
  for (const upstream of [
    new Response('private', { status: 401 }),
    Response.redirect('https://other.example'),
    new Response('private', { status: 503 }),
    null,
  ]) {
    env.RECORDER = {
      async fetch() {
        if (!upstream) throw Error('private')
        return upstream
      },
    }
    const result = await send(discordPath, '', { method: 'POST', headers: discordHeaders, body: '{}' })
    assert.equal(result.status, upstream?.status === 401 ? 401 : 502)
    assert.equal(result.headers.get('location'), null)
    assert.equal(result.headers.get('cache-control'), 'private, no-store')
    assert.doesNotMatch(await result.text(), /private/)
  }
})

test('public sign-in cannot expose the repository, team or project data', async (t) => {
  const { env, send, calls } = setup(t)
  assert.equal(await (await send('/')).text(), 'sign-in shell')
  assert.deepEqual(await (await send('/api/session')).json(), { me: null, local: false })
  for (const name of [
    'docs',
    'docs/recent',
    'doc?path=docs/index.md',
    'asset?path=docs/art/editor.jpg',
    'comments',
    'team',
    'tasks',
    'activity',
  ]) {
    const response = await send('/api/' + name, '__Host-studio=invalid')
    assert.equal(response.status, 401, name)
    assert.match(response.headers.get('Cache-Control')!, /no-store/)
    assert.match(response.headers.get('Content-Security-Policy')!, /frame-ancestors 'none'/)
    assert.equal(response.headers.get('Referrer-Policy'), 'no-referrer')
  }
  assert.equal((await send('https://other.example/api/session')).status, 403)
  assert.equal((await send('/auth/github?next=//other.example')).status, 400)
  assert.equal((await send('/auth/github?next=/authorize?%0d%0aLocation:foo')).status, 400)
  env.OWNER_ID = ''
  assert.equal((await send('/auth/github')).status, 503)
  assert.deepEqual(calls, [])
})

test('a Discord session or citation returns to its original Studio view after sign-in', async (t) => {
  const { login, send } = setup(t)
  await login('creator', '/#/sessions/discord-123')
  await login('creator', '/#/sessions/design-123?cue=s1p32c450')
  for (const invalid of [
    '//#/sessions/a',
    '/#/sessions/../team',
    '/#/sessions/a?cue=other',
    '/#/sessions/one\r\nLocation:two',
    'https://elsewhere.example/#/sessions/a',
  ]) {
    assert.equal((await send('/auth/github?next=' + encodeURIComponent(invalid))).status, 400)
  }
})

test('the Worker rejects redirects when redeeming GitHub codes and never starts a session', async (t) => {
  const { begin, send, calls, DB } = setup(t)
  const flow = await begin('redirect')
  assert.equal((await send(flow.callback, flow.cookie)).status, 401)
  assert.deepEqual(calls, ['/login/oauth/access_token'])
  assert.equal(await DB.prepare('SELECT COUNT(*) AS n FROM sessions').first('n'), 0)
})

test('login state is hashed, bound to this browser, expiring and single use', async (t) => {
  const { DB, send, begin, calls } = setup(t)
  const { state, callback, cookie } = await begin('creator')
  assert.equal(await DB.prepare('SELECT state FROM login').first('state'), digest(state))
  assert.equal((await send(callback)).status, 400)
  assert.equal((await send(callback, '__Host-login=different')).status, 400)
  assert.equal((await send(callback.replace(state, 'wrong'), cookie)).status, 400)
  assert.deepEqual(calls, [])
  assert.equal((await send(callback, cookie)).status, 303)
  assert.equal((await send(callback, cookie)).status, 400)
  const expired = await begin('outside')
  await DB.exec('UPDATE login SET expires=0')
  assert.equal((await send(expired.callback, expired.cookie)).status, 400)
  assert.deepEqual(calls, ['/login/oauth/access_token', '/user'])
  const rejected = await begin('denied')
  assert.equal((await send(rejected.callback, rejected.cookie)).status, 401)
  const organization = await begin('organization')
  assert.equal((await send(organization.callback, organization.cookie)).status, 403)
})

test('owner bootstrap honors the OAuth return path and only stores a hashed web session', async (t) => {
  const { login, send, DB, write } = setup(t)
  const cookie = await login(
    'creator',
    '/authorize?state=app&redirect_uri=http%3A%2F%2Flocalhost%3A4222%2Fcallback',
  )
  assert.equal(await DB.prepare('SELECT hash FROM sessions').first('hash'), hashFromCookie(cookie))
  assert.deepEqual(await (await send('/api/session', cookie)).json(), {
    me: { id: '40', login: 'creator', role: 'owner' },
    local: false,
    workspace: 'Studiowick',
    branch: 'main',
    repo: 'test/studio',
  })
  assert.equal((await send('/auth/logout', cookie)).status, 404)
  assert.equal((await send('/auth/logout', cookie, { method: 'POST' })).status, 403)
  assert.equal((await write('/auth/logout', cookie, {})).status, 204)
  assert.equal((await send('/api/team', cookie)).status, 401)
  const second = await login('creator')
  await DB.exec('UPDATE sessions SET expires=0')
  assert.equal((await send('/api/team', second)).status, 401)
})

test('the read-only document endpoint rejects even a signed-in owner without contacting GitHub', async (t) => {
  const { login, write, calls } = setup(t)
  const owner = await login('creator')
  const request = { path: 'docs/index.md', sha: 'index', text: '<!-- studiowick:v1 -->\n# Edited' }
  const before = calls.length
  assert.equal((await write('/api/doc', '', request, 'PUT')).status, 401)
  assert.equal((await write('/api/doc', owner, request, 'PUT')).status, 404)
  assert.equal(calls.length, before)
})

test('switching to an uninvited GitHub account signs out only the browser making the request', async (t) => {
  const { login, send, begin } = setup(t)
  const current = await login('creator')
  const other = await login('creator')
  const outsider = await begin('outside')
  assert.equal((await send(outsider.callback, current)).status, 400)
  assert.equal((await send('/api/team', current)).status, 200)
  const denied = await send(outsider.callback, current + '; ' + outsider.cookie)
  assert.equal(denied.headers.get('Location'), '/?denied')
  assert.ok(denied.headers.getSetCookie().some((c) => c.startsWith('__Host-studio=;') && c.includes('Max-Age=0')))
  assert.equal((await send('/api/team', current)).status, 401)
  assert.equal((await send('/api/team', other)).status, 200)
})

test('rotating the owner invalidates old membership and prevents privilege changes in existing sessions', async (t) => {
  const { env, send, login, write } = setup(t)
  const first = await login('creator')
  await write('/api/team', first, { login: 'lead', role: 'viewer' })
  const existing = await login('lead')
  const before = await findMember(env, '38')
  assert.equal(before?.role, 'viewer')
  env.OWNER_ID = '38'
  assert.equal(await findMember(env, '40'), null)
  assert.equal((await send('/api/team', first)).status, 401)
  assert.equal((await write('/api/team', existing, { login: 'outside', role: 'viewer' })).status, 403)
  const next = await login('lead')
  assert.notEqual((await findMember(env, '38'))?.epoch, before?.epoch)
  assert.equal((await send('/api/team', existing)).status, 401)
  assert.deepEqual(await (await send('/api/team', next)).json(), {
    isPrimary: true,
    members: [{ id: '38', login: 'lead', role: 'owner' }],
  })
  assert.equal((await write('/api/team', next, { login: 'creator', role: 'contributor' })).status, 201)
  assert.equal((await send('/api/team', first)).status, 401)
  const another = await login('lead')
  assert.equal((await send('/api/team', next)).status, 200)
  assert.equal((await send('/api/team', another)).status, 200)
})

test('co-owner grants follow GitHub IDs, rotate credentials and preserve private notes on both transitions', async (t) => {
  const { DB, env, login, begin, send, write } = setup(t)
  const primary = await login('creator')
  const primaryEpoch = (await findMember(env, '40'))?.epoch
  await write('/api/team', primary, { login: 'lead', role: 'lead' })
  const oldSession = await login('lead')
  const otherSession = await login('lead')
  const oldEpoch = (await findMember(env, '38'))?.epoch
  await DB.exec(`INSERT INTO design_sessions(id,recordedAt,manifest,total) VALUES ('session','now','{}',0);
    INSERT INTO design_reviews VALUES ('session','38','item',1,'private note')`)
  const role = (as: string, role: string) => write('/api/team', as, { id: '38', role }, 'PATCH')
  assert.equal((await role(oldSession, 'owner')).status, 403)
  assert.equal((await role(primary, 'owner')).status, 200)
  const granted = await findMember(env, '38')
  assert.equal(granted?.role, 'owner')
  assert.notEqual(granted?.epoch, oldEpoch)
  assert.equal(await DB.prepare("SELECT ownerId FROM studio_co_owners WHERE memberId='38'").first('ownerId'), '40')
  for (const cookie of [oldSession, otherSession]) assert.equal((await send('/api/team', cookie)).status, 401)
  const coOwner = await login('renamed')
  const recycled = await begin('recycled')
  assert.equal((await send(recycled.callback, recycled.cookie)).headers.get('Location'), '/?denied')
  await login('creator')
  assert.equal((await findMember(env, '40'))?.epoch, primaryEpoch)
  assert.equal((await findMember(env, '38'))?.epoch, granted?.epoch)
  const members = [
    { id: '40', login: 'creator', role: 'owner' },
    { id: '38', login: 'renamed', role: 'owner' },
  ]
  assert.deepEqual(await (await send('/api/team', primary)).json(), { members, isPrimary: true })
  assert.deepEqual(await (await send('/api/team', coOwner)).json(), { members })
  assert.deepEqual(await (await send('/api/session', coOwner)).json(), {
    me: members[1],
    local: false,
    workspace: 'Studiowick',
    branch: 'main',
    repo: 'test/studio',
  })
  assert.equal((await role(primary, 'lead')).status, 200)
  assert.equal((await send('/api/team', coOwner)).status, 401)
  assert.notEqual((await findMember(env, '38'))?.epoch, granted?.epoch)
  assert.equal(await DB.prepare('SELECT count(*) AS n FROM studio_co_owners').first('n'), 0)
  assert.equal(await DB.prepare('SELECT note FROM design_reviews').first('note'), 'private note')
  const demoted = await login('renamed')
  assert.equal((await write('/api/team', demoted, { login: 'outside', role: 'viewer' })).status, 403)
  assert.deepEqual(
    (await DB.prepare("SELECT actor, subject FROM activity WHERE action='changed access for' ORDER BY id").all())
      .results,
    [
      { actor: 'creator', subject: 'lead to owner' },
      { actor: 'creator', subject: 'renamed to lead' },
    ],
  )
})

test('co-owners can manage ordinary members but only the primary can promote or demote another owner', async (t) => {
  const { login, write } = setup(t)
  const primary = await login('creator')
  const patch = (cookie: string, id: string, role: string) => write('/api/team', cookie, { id, role }, 'PATCH')
  const remove = (cookie: string, id: string) => write('/api/team', cookie, { id }, 'DELETE')
  await write('/api/team', primary, { login: 'lead', role: 'lead' })
  assert.equal((await patch(primary, '38', 'owner')).status, 200)
  const coOwner = await login('lead')
  assert.equal((await write('/api/team', coOwner, { login: 'outside', role: 'owner' })).status, 400)
  const invite = () => write('/api/team', coOwner, { login: 'outside', role: 'viewer' })
  assert.equal((await invite()).status, 201)
  assert.equal((await patch(coOwner, '41', 'lead')).status, 200)
  assert.equal((await patch(coOwner, '41', 'owner')).status, 403)
  assert.equal((await remove(coOwner, '41')).status, 200)
  assert.equal((await invite()).status, 201)
  assert.equal((await patch(primary, '41', 'owner')).status, 200)
  for (const id of ['38', '40', '41']) {
    assert.equal((await patch(coOwner, id, 'viewer')).status, 403)
    assert.equal((await remove(coOwner, id)).status, 403)
    assert.equal((await remove(primary, id)).status, 403)
  }
  assert.equal((await patch(primary, '40', 'viewer')).status, 403)
  assert.equal((await patch(primary, 'missing', 'owner')).status, 403)
  assert.equal((await patch(primary, '41', 'contributor')).status, 200)
  assert.equal((await remove(coOwner, '41')).status, 200)
})

test('primary transfer invalidates co-owners immediately, even when one becomes the new primary', async (t) => {
  const { env, DB, login, write, send } = setup(t)
  const first = await login('creator')
  for (const { id, login } of [users.lead, users.outside]) {
    await write('/api/team', first, { login, role: 'lead' })
    await write('/api/team', first, { id: String(id), role: 'owner' }, 'PATCH')
  }
  const previous = await login('lead')
  const another = await login('outside')
  const before = (await findMember(env, '38'))?.epoch
  env.OWNER_ID = '38'
  for (const id of ['38', '40', '41']) assert.equal(await findMember(env, id), null)
  for (const cookie of [first, previous, another]) assert.equal((await send('/api/team', cookie)).status, 401)
  const current = await login('lead')
  assert.notEqual((await findMember(env, '38'))?.epoch, before)
  assert.equal(await DB.prepare('SELECT count(*) AS n FROM studio_co_owners').first('n'), 0)
  for (const cookie of [first, previous, another]) assert.equal((await send('/api/team', cookie)).status, 401)
  await DB.exec("INSERT INTO members(id,login,role) VALUES('41','outside','owner')")
  assert.equal(await findMember(env, '41'), null)
  assert.deepEqual(await (await send('/api/team', current)).json(), {
    isPrimary: true,
    members: [{ id: '38', login: 'lead', role: 'owner' }],
  })
})

test('only owners can invite GitHub users, only current IDs retain access, and removal revokes sessions', async (t) => {
  const { DB, login, begin, send, write } = setup(t)
  const account = { login: 'lead', role: 'lead' }
  const owner = await login('creator')
  const unaffiliated = await begin('outside')
  const refused = await send(unaffiliated.callback, unaffiliated.cookie)
  assert.equal(refused.headers.get('Location'), '/?denied')
  assert.ok(!refused.headers.getSetCookie().some((c) => /^__Host-studio=[^;]/.test(c)))
  assert.equal((await write('/api/team', owner, account, 'POST', 'https://foreign.example')).status, 403)
  assert.equal((await write('/api/team', owner, { ...account, role: 'owner' })).status, 400)
  assert.equal((await write('/api/team', owner, { ...account, login: 'foo/bar' })).status, 400)
  assert.equal((await write('/api/team', owner, { ...account, login: 'missing' })).status, 404)
  assert.equal((await write('/api/team', owner, { ...account, login: 'organization' })).status, 403)
  assert.equal((await write('/api/team', owner, { id: '40' }, 'DELETE')).status, 403)
  assert.equal((await write('/api/team', owner, account)).status, 201)
  assert.equal((await write('/api/team', owner, account)).status, 409)
  const recycled = await begin('recycled')
  assert.equal((await send(recycled.callback, recycled.cookie)).headers.get('Location'), '/?denied')
  const lead = await login('renamed')
  assert.deepEqual(await (await send('/api/team', lead)).json(), {
    members: [
      { id: '40', login: 'creator', role: 'owner' },
      { id: '38', login: 'renamed', role: 'lead' },
    ],
  })
  assert.equal((await write('/api/team', lead, account)).status, 403)
  assert.equal((await write('/api/team', owner, { id: '38', role: 'viewer' }, 'PATCH')).status, 200)
  assert.equal((await write('/api/tasks', lead, { title: 'Denied' })).status, 403)
  assert.equal((await write('/api/team', owner, { id: '38' }, 'DELETE')).status, 200)
  assert.equal((await send('/api/tasks', lead)).status, 401)
  assert.equal((await write('/api/team', owner, account)).status, 201)
  assert.equal((await send('/api/tasks', lead)).status, 401)
  assert.equal(await DB.prepare('SELECT COUNT(*) AS n FROM activity').first('n'), 4)
})

test('invites use the read-only installation and fail closed on missing, limited or mismatched users', async (t) => {
  const { DB, login, write, calls } = setup(t)
  const owner = await login('creator')
  assert.equal(calls.includes('/app/installations/77/access_tokens'), false)
  const invite = (name: string) => write('/api/team', owner, { login: name, role: 'lead' })
  for (const [name, status, reason] of [
    ['missing', 404, /find that username/],
    ['limited', 429, /limiting/],
    ['throttled', 429, /limiting/],
    ['unavailable', 502, /try again later/],
    ['recycled', 502, /unexpected account/],
  ] as const) {
    const response = await invite(name)
    assert.equal(response.status, status)
    assert.match(((await response.json()) as { error: string }).error, reason)
  }
  assert.equal(await DB.prepare('SELECT COUNT(*) AS n FROM members').first('n'), 1)
  assert.equal(await DB.prepare('SELECT COUNT(*) AS n FROM activity').first('n'), 0)
  const added = await invite('LeAd')
  assert.equal(added.status, 201)
  assert.deepEqual(await added.json(), { id: '38', login: 'lead', role: 'lead' })
  assert.equal(calls.filter((path) => path === '/app/installations/77/access_tokens').length, 1)
})

test('comments require a document, a contributor and bounded same-origin JSON', async (t) => {
  const { login, write, send } = setup(t)
  const owner = await login('creator')
  await write('/api/team', owner, { login: 'lead', role: 'contributor' })
  const member = await login('lead')
  const doc = '/api/comments?thread=docs/index.md'
  const data = { text: '  Is the new opening readable?  ', actor: 'creator' }
  assert.equal((await write(doc, member, data)).status, 201)
  assert.equal((await write(doc, member, data, 'POST', 'https://foreign.example')).status, 403)
  assert.equal((await write(doc.replace('index', '../index'), member, data)).status, 400)
  assert.equal((await write(doc.replace('index', 'missing'), member, data)).status, 404)
  assert.equal((await write(doc, member, { text: '  ' })).status, 400)
  assert.equal((await write(doc, member, { text: 'x'.repeat(4001) })).status, 400)
  assert.equal((await write(doc, member, { text: 'x'.repeat(600001) })).status, 413)
  assert.equal(
    (await send(doc, member, { method: 'POST', headers: { Origin: origin }, body: 'plain' })).status,
    415,
  )
  await write('/api/team', owner, { id: '38', role: 'viewer' }, 'PATCH')
  assert.equal((await write(doc, member, data)).status, 403)
  const { comments } = (await (await send(doc, member)).json()) as {
    comments: { actor: string; text: string }[]
  }
  assert.equal(comments.length, 1)
  assert.equal(comments[0].actor, 'lead')
  assert.equal(comments[0].text, data.text.trim())
  const { activity } = (await (await send('/api/activity', member)).json()) as {
    activity: { action: string; link: string }[]
  }
  assert.deepEqual(
    activity.filter((a) => a.action === 'commented on').map((a) => a.link),
    ['#/docs/docs/index.md'],
  )
})
