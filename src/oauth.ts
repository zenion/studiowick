// Hosted entry point. GitHub authenticates the human, Studio issues its own
// per-member MCP grants. A web session alone never authorizes an MCP call.
import OAuthProvider, {
  AuthorizationError,
  CimdFetchError,
  OAuthError,
  insufficientScope,
  type AuthRequest,
  type ConsentDescription,
  type OAuthHelpers,
  type OAuthResourceContext,
} from '@cloudflare/workers-oauth-provider'
import { findMember, sessionMember } from './auth.ts'
import { createHash } from 'node:crypto'
import { mcp } from './mcp.ts'
import { sessionAccess } from './design-sessions.ts'
import { route, handleError } from './router.ts'
import { docsWebhook } from './webhook.ts'
import { sessionQueue } from './session-queue.ts'
import { type Env, type Member, HttpError, audit } from './shared.ts'

type Bindings = Env & { OAUTH_KV: KVNamespace; CHATGPT_REDIRECT_URI?: string }
type Hosted = Bindings & { OAUTH_PROVIDER: OAuthHelpers }
type Principal = { id: string; epoch: string }
type Grant = Principal & { readSessions?: boolean }
type ConsentRequest = AuthRequest & { member: Principal; offeredSessions: boolean }
const read = 'studio:read'
const write = 'tasks:write'
const offline = 'offline_access'
const scopes = [read, write, offline]
const refreshLifetime = 30 * 86400
const escape = (value: string) => value.replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';')

function permittedRedirect(uri: unknown, env: Bindings) {
  if (typeof uri !== 'string') return false
  if (uri === (env.CHATGPT_REDIRECT_URI || 'https://chatgpt.com/connector_platform_oauth_redirect')) {
    return /^https:\/\/chatgpt\.com\/(connector_platform_oauth_redirect|connector\/oauth\/[A-Za-z0-9_-]+)$/.test(
      uri,
    )
  }
  // Desktop clients can bind a random port. The provider separately checks the client's
  // registered host and path, PKCE challenge and code-exchange redirect.
  return /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d{1,5}\/callback(\/[A-Za-z0-9_-]+)?$/.test(uri)
}

function consentPage(client: ConsentDescription, member: Member, handle: string, offeredSessions: boolean) {
  const canWrite = member.role !== 'viewer' && (!client.scope.length || client.scope.includes(write))
  const canRefresh = !client.scope.length || client.scope.includes(offline)
  return `<!doctype html>
<html lang="en"><head><title>Connect to Studiowick</title>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body{margin:0;color:#1c2923;background:#f9faf8;font:16px/1.5 system-ui}
main{max-width:31rem;margin:8vh auto;padding:1.4rem;overflow-wrap:anywhere}
h1{font-size:1.6rem;line-height:1.25}small{color:#116450}p{color:#3d5147}
label{display:block;margin:1.1rem 0}input{accent-color:#116450}button{padding:.65rem 1.1rem;color:inherit;background:#dce3dd;border:0;border-radius:7px;margin:.7rem .6rem 0 0;font:inherit;cursor:pointer}
button[value=allow]{background:#116450;color:#fff;font-weight:600}
</style></head><body><main><small>Studiowick · @${escape(member.login)}</small>
<h1>Connect ${escape(client.clientName)}?</h1>
<p>${client.clientDomain ? 'Published by <strong>' + escape(client.clientDomain) + '</strong>.' : 'This app supplied its own name. Check the destination before continuing.'}
Access will go to <strong>${escape(client.redirectHost)}</strong>.</p>
${client.redirectIsLoopback ? '<p>This connects an app on your computer. Continue only if you started this sign-in.</p>' : ''}
<form action="/authorize" method="post">
<input type="hidden" name="handle" value="${escape(handle)}">
<p>The app can read published documents and their discussions, tasks and notes, team logins and roles, and recent activity (<code>studio:read</code>). It cannot edit documents.</p>
${offeredSessions ? '<label><input type="checkbox" name="sessions"> Allow reading design session transcripts, summaries and my review notes. This includes speaker names and timestamps.</label>' : ''}
${canWrite ? '<label><input type="checkbox" name="write"> Allow creating, changing and archiving tasks as you (<code>tasks:write</code>).</label>' : ''}
${canRefresh ? '<label><input type="checkbox" name="refresh" checked> Stay connected for up to 30 days (<code>offline_access</code>).</label>' : ''}
<button name="decision" value="deny">Cancel</button><button name="decision" value="allow">Connect</button>
</form></main></body></html>`
}

async function authorize(req: Request, env: Hosted): Promise<Response> {
  const url = new URL(req.url)
  if (req.method !== 'GET' && req.method !== 'POST') throw new HttpError(405, 'Unsupported authorization method.')
  if (req.method === 'POST' && req.headers.get('Origin') !== env.ORIGIN)
    throw new HttpError(403, 'Unexpected approval origin.')
  const member = await sessionMember(req, env)
  const oauth = env.OAUTH_PROVIDER
  if (req.method === 'GET') {
    if (url.pathname.length + url.search.length > 8192) throw new HttpError(400, 'Authorization request too long.')
    if (!member) {
      const login = new URL('/auth/github', env.ORIGIN)
      login.searchParams.set('next', url.pathname + url.search)
      return new Response(null, {
        status: 303,
        headers: {
          Location: login.href,
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        },
      })
    }
    if (!member.epoch) throw new HttpError(403, 'Membership unavailable.')
    const request = await oauth.parseAuthRequest(req)
    if (
      !permittedRedirect(request.redirectUri, env) ||
      request.resource !== env.ORIGIN + '/mcp' ||
      (request.scope.length && !request.scope.includes(read)) ||
      request.scope.some((s) => !scopes.includes(s)) ||
      request.codeChallengeMethod !== 'S256' ||
      !request.codeChallenge ||
      !/^[a-zA-Z0-9_-]{43}$/.test(request.codeChallenge)
    ) {
      throw new HttpError(400, 'Check the callback, requested permissions and S256 challenge.')
    }
    const client = await oauth.describeConsent(request)
    // Store the principal alongside the validated request in the provider's
    // browser-bound transaction. An account switch must require fresh consent.
    const bound: ConsentRequest = {
      ...request,
      member: { id: member.id, epoch: member.epoch },
      offeredSessions: sessionAccess(env, member),
    }
    const { handle, headers } = await oauth.beginConsent(bound)
    headers.set('Content-Type', 'text/html; charset=utf-8')
    headers.set(
      'Content-Security-Policy',
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; style-src 'unsafe-inline'",
    )
    // The consent form needs a same-origin Origin header on its POST. A
    // no-referrer policy would turn that header into "null" in browsers.
    headers.set('Referrer-Policy', 'strict-origin')
    return new Response(consentPage(client, member, handle, bound.offeredSessions), { headers })
  }

  if (!member?.epoch) throw new HttpError(403, 'Sign in to Studio again.')
  if (req.headers.get('Content-Type')?.split(';')[0] !== 'application/x-www-form-urlencoded') {
    throw new HttpError(415, 'Use the Studio consent form.')
  }
  const form = new URLSearchParams(await req.text())
  const handle = form.get('handle') ?? ''
  if (form.get('decision') !== 'allow') {
    const denied = await oauth.denyConsent(req, handle)
    return new Response(null, { status: 303, headers: denied.headers })
  }
  const { request, headers } = await oauth.approveConsent(req, handle)
  const { member: grant, offeredSessions } = request as ConsentRequest
  if (!grant || grant.id !== member.id || grant.epoch !== member.epoch)
    throw new HttpError(403, 'Account changed. Connect again.')
  // Two browser windows can have different consent handles for the same
  // PKCE request. The provider replaces an existing grant at approval time,
  // before a callback is redeemed. Claim this request atomically in D1 first.
  const key = createHash('sha256')
    .update(JSON.stringify([member.id, request.clientId, request.codeChallenge]))
    .digest('hex')
  const claimed = await env.DB.prepare(
    "INSERT INTO sessions(hash,memberId,expires,kind) VALUES (?,?,?,'oauth-consent') ON CONFLICT(hash) DO NOTHING RETURNING hash",
  )
    .bind('oauth:' + key, member.id, Date.now() + refreshLifetime * 1000)
    .first()
  if (!claimed) {
    headers.set('Content-Type', 'text/plain; charset=utf-8')
    headers.set('Cache-Control', 'no-store')
    return new Response(
      'This sign-in request was already used. Close this tab. If the assistant is still disconnected, start a new sign-in from the assistant.',
      { status: 409, headers },
    )
  }
  const scope = [read]
  if (form.has('write') && member.role !== 'viewer' && (!request.scope.length || request.scope.includes(write)))
    scope.push(write)
  if (form.has('refresh') && (!request.scope.length || request.scope.includes(offline))) scope.push(offline)
  // The base read scope predates session search. An old grant, a narrower
  // consent page or a client-supplied parameter must never enable this access.
  const readSessions = offeredSessions === true && form.get('sessions') === 'on' && sessionAccess(env, member)
  const { redirectTo } = await oauth.completeAuthorization({
    request,
    userId: member.id,
    scope,
    metadata: {},
    props: { id: grant.id, epoch: grant.epoch, readSessions } satisfies Grant,
  })
  await audit(env, member, 'connected an assistant', scope.includes(write) ? 'Read and update tasks' : 'Read only')
  headers.set('Location', redirectTo)
  headers.set('Referrer-Policy', 'no-referrer')
  return new Response(null, { status: 303, headers })
}

async function active(env: Env, id: string | undefined, grant: Grant) {
  if (!id || id !== grant?.id || !grant.epoch) return null
  const member = await findMember(env, id)
  return member?.epoch === grant.epoch ? member : null
}

function provider(env: Bindings) {
  return new OAuthProvider<Hosted>({
    apiRoute: '/mcp',
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/token',
    clientRegistrationEndpoint: '/register',
    resourceMetadata: { resource: env.ORIGIN + '/mcp', authorization_servers: [env.ORIGIN] },
    scopesSupported: scopes,
    accessTokenTTL: 1800,
    refreshTokenTTL: refreshLifetime,
    clientRegistrationTTL: 90 * 86400,
    clientIdMetadataDocumentEnabled: true,
    allowTokenExchangeGrant: false,
    clientRegistrationCallback({ clientMetadata }) {
      const urls = clientMetadata.redirect_uris
      if (!Array.isArray(urls) || !urls.length || !urls.every((uri) => permittedRedirect(uri, env))) {
        return {
          code: 'invalid_redirect_uri',
          description:
            'Use a loopback callback such as http://127.0.0.1:8080/callback or the configured HTTPS callback.',
        }
      }
    },
    async tokenExchangeCallback({ env, props, userId, scope }) {
      if (!(await active(env, userId, props)))
        throw new OAuthError('invalid_grant', { description: 'Membership expired.' })
      if (!scope.includes(offline)) return { refreshTokenTTL: 0 }
    },
    apiHandler: {
      async fetch(req, _bindings, ctx) {
        const { props, auth } = ctx as OAuthResourceContext<Grant>
        if (!auth.scope.includes(read)) return insufficientScope(auth, [read])
        const member = await active(env, auth.userId, props)
        if (!member) throw new HttpError(403, 'Membership expired. Connect again.')
        return mcp(req, env, member, {
          writeTasks: auth.scope.includes(write),
          readSessions: props.readSessions === true,
        })
      },
    },
    defaultHandler: {
      fetch(req, env) {
        return new URL(req.url).pathname === '/authorize' ? authorize(req, env) : route(req, env)
      },
    },
    onError: () => {}, // Never log request-derived OAuth error details.
  })
}

export default {
  queue: sessionQueue,
  async fetch(req: Request, env: Bindings, ctx: ExecutionContext): Promise<Response> {
    try {
      const url = new URL(req.url)
      if (url.protocol !== 'https:' || url.origin !== env.ORIGIN || env.LOCAL_DOCS)
        throw new HttpError(403, 'Unexpected Studio address.')
      if (url.pathname === '/hooks/github') return await docsWebhook(req, env, ctx)
      if (url.pathname.startsWith('/mcp') && url.pathname !== '/mcp')
        throw new HttpError(404, 'Unknown MCP endpoint.')
      // Keep the real binding identity for the GitHub installation token cache.
      // Web requests still pass through Studio's session and same-origin checks.
      const protocol =
        url.pathname.startsWith('/.well-known/') ||
        ['/mcp', '/authorize', '/token', '/register'].includes(url.pathname)
      if (
        !protocol &&
        (url.pathname.startsWith('/api/') ||
          url.pathname.startsWith('/auth/') ||
          req.method === 'GET' ||
          req.method === 'HEAD')
      )
        return route(req, env, ctx)
      // The provider installs its helpers on the request-local binding object.
      return await provider(env).fetch(req, { ...env } as Hosted, ctx)
    } catch (error) {
      if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
        return handleError(new HttpError(400, 'Invalid or expired authorization. Connect again from the app.'))
      }
      return handleError(error)
    }
  },
}
