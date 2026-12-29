import { Buffer } from 'node:buffer'
import { auth, publicProfile, sessionMember, team } from './auth.ts'
import { tasks } from './tasks.ts'
import { documents } from './documents.ts'
import { searchSchema, searchWorkspace } from './workspace-search.ts'
import { designSessions, sessionAccess } from './design-sessions.ts'
import { auditStatement, body, type Env, HttpError, json, type Member, requireRole } from './shared.ts'

export function handleError(e: unknown): Response {
  if (e instanceof HttpError) return json({ error: e.message }, e.status)
  if (e instanceof Error && e.name === 'ZodError') return json({ error: 'Check the fields and try again.' }, 400)
  console.error(JSON.stringify({ event: 'unexpected_failure', type: e instanceof Error ? e.name : typeof e }))
  return json({ error: 'Studio could not complete this operation. Please try again.' }, 500)
}

async function comments(req: Request, env: Env, me: Member) {
  const thread = new URL(req.url).searchParams.get('thread') || ''
  if (!/^docs\/[^?#\\]+\.md$/.test(thread) || thread.length > 240 || thread.includes('..'))
    throw new HttpError(400, 'Choose a document.')
  if (req.method === 'GET') {
    const rows = await env.DB.prepare('SELECT * FROM comments WHERE thread=? ORDER BY id DESC LIMIT 100')
      .bind(thread)
      .all()
    return json({ comments: rows.results.reverse() })
  }
  if (req.method !== 'POST') throw new HttpError(405, 'Method not supported.')
  requireRole(me, 'contributor')
  const { text } = await body(req)
  if (typeof text !== 'string' || !text.trim() || text.length > 4000)
    throw new HttpError(400, 'Enter a comment of up to 4,000 characters.')
  await documents(new Request(new URL('/api/doc?path=' + encodeURIComponent(thread), req.url)), env, me)
  await env.DB.batch([
    env.DB.prepare('INSERT INTO comments(thread,actor,text,at) VALUES (?,?,?,?)').bind(
      thread,
      me.login,
      text.trim(),
      new Date().toISOString(),
    ),
    auditStatement(env, me, 'commented on', thread, '#/docs/' + thread),
  ])
  return json({ ok: true }, 201)
}

type Activity = { id: number; actor: string; action: string; subject: string; link: string; at: string }

export async function readActivity(env: Env, limit: number, offset = 0, since = '') {
  const rows = await env.DB.prepare(
    'SELECT id,actor,action,subject,link,at FROM activity WHERE at>=? ORDER BY id DESC LIMIT ? OFFSET ?',
  )
    .bind(since, limit, offset)
    .all<Activity>()
  return rows.results
}

async function readBody(body: ReadableStream<Uint8Array>, limit: number) {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const part = await reader.read()
    if (part.done) break
    size += part.value.length
    if (size > limit) {
      await reader.cancel()
      throw new HttpError(413, 'Request too large.')
    }
    chunks.push(part.value)
  }
  return Buffer.concat(chunks)
}

const interactionsPath = '/api/discord/interactions'

// Discord has no Studio session. Only the recorder verifies its signature, so
// preserve the original bytes and never derive the binding URL from the caller.
async function discordInteraction(req: Request, env: Env) {
  if (
    req.method !== 'POST' ||
    req.url !== env.ORIGIN + interactionsPath ||
    !env.RECORDER ||
    env.LOCAL_DOCS ||
    env.LOCAL_SESSIONS
  )
    throw new HttpError(404, 'Unknown webhook.')
  const signature = req.headers.get('x-signature-ed25519') ?? ''
  const timestamp = req.headers.get('x-signature-timestamp') ?? ''
  if (!/^[a-f0-9]{128}$/i.test(signature) || !/^\d{1,12}$/.test(timestamp))
    throw new HttpError(401, 'Invalid signature.')
  if (req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
    throw new HttpError(415, 'Use a JSON request.')
  if (!req.body) throw new HttpError(400, 'Missing interaction.')
  const limit = 64 * 1024
  if (Number(req.headers.get('content-length')) > limit) throw new HttpError(413, 'Request too large.')
  const bytes = await readBody(req.body, limit)
  try {
    const response = await env.RECORDER.fetch('https://recorder/interactions', {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        'x-signature-ed25519': signature,
        'x-signature-timestamp': timestamp,
      },
      body: bytes,
    })
    if (response.status === 200 && response.headers.get('content-type')?.split(';')[0] === 'application/json')
      return new Response(response.body, { headers: { 'content-type': 'application/json' } })
    await response.body?.cancel()
    if (response.status >= 400 && response.status < 500) return new Response(null, { status: response.status })
  } catch {
    // Keep service errors, request metadata and credentials private.
  }
  throw new HttpError(502, 'Recorder unavailable.')
}

async function dispatch(req: Request, env: Env, ctx?: ExecutionContext) {
  const { pathname, origin } = new URL(req.url)
  if (!env.ORIGIN || env.ORIGIN !== origin || (!env.LOCAL_DOCS && !origin.startsWith('https://')))
    throw new HttpError(403, 'Unexpected Studio address.')
  if (pathname === interactionsPath) return discordInteraction(req, env)
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    if (req.headers.get('Origin') !== origin) throw new HttpError(403, 'Studio writes require the same origin.')
    if (req.body) {
      req = new Request(req.url, {
        method: req.method,
        headers: req.headers,
        body: await readBody(req.body, 600_000),
      })
    }
  }
  if (pathname.startsWith('/auth/')) return auth(req, env)
  if (!pathname.startsWith('/api/')) {
    if ((req.method === 'GET' || req.method === 'HEAD') && env.ASSETS) return env.ASSETS.fetch(req)
    throw new HttpError(404, 'Page unavailable.')
  }
  const me = await sessionMember(req, env)
  if (pathname === '/api/session' && req.method === 'GET')
    return json({
      me: me ? publicProfile(me) : null,
      designSessions: me && sessionAccess(env, me) ? true : undefined,
      local: !!env.LOCAL_DOCS,
      workspace: me ? env.STUDIO_NAME || 'Studiowick' : undefined,
      branch: me ? env.BRANCH : undefined,
      repo: me ? env.REPO : undefined,
    })
  if (!me) throw new HttpError(401, 'Sign in with an invited GitHub account.')
  if (pathname === '/api/search' && req.method === 'POST')
    return json(await searchWorkspace(env, me, searchSchema.parse(await body(req)), true))
  if (pathname === '/api/design-sessions' || pathname.startsWith('/api/design-sessions/'))
    return designSessions(req, env, me)
  if (pathname === '/api/team') return team(req, env, me)
  if (pathname === '/api/comments') return comments(req, env, me)
  if (pathname === '/api/activity' && req.method === 'GET') return json({ activity: await readActivity(env, 80) })
  if (pathname.startsWith('/api/tasks')) return tasks(req, env, me)
  return documents(req, env, me, ctx)
}

// Static assets contain only the sign-in shell and app code. Every request for
// project content, including images, must pass a membership check.
export async function route(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const response = await dispatch(req, env, ctx).catch(handleError)
  const headers = new Headers(response.headers)
  headers.set('Cache-Control', 'private, no-store')
  headers.set('Referrer-Policy', 'no-referrer')
  headers.set('X-Content-Type-Options', 'nosniff')
  headers.set('X-Frame-Options', 'DENY')
  headers.set(
    'Content-Security-Policy',
    "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; img-src 'self' data:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; form-action 'self'; connect-src 'self'",
  )
  return new Response(response.body, { status: response.status, headers })
}
