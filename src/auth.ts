import { type Env, type Member, auditStatement, body, HttpError, json, requireRole, roles } from './shared.ts'
import { Buffer } from 'node:buffer'
import { githubProfile } from './github.ts'
import { isSessionLink } from './session-types.ts'

const random = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
const digest = async (s: string) =>
  Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))).toString('base64url')
function cookie(req: Request, key: string) {
  return (req.headers.get('Cookie') ?? '')
    .split(';')
    .map((s) => s.trim())
    .find((s) => s.startsWith('__Host-' + key + '='))
    ?.split('=')[1]
}
function setCookie(key: string, value: string, seconds: number) {
  return '__Host-' + key + '=' + value + '; HttpOnly; Path=/; Secure; SameSite=Lax; Max-Age=' + seconds
}
function redirect(url: string, ...cookies: string[]) {
  const headers = new Headers({ Location: url })
  for (const c of cookies) headers.append('Set-Cookie', c)
  return new Response(null, { status: 303, headers })
}
// Owners without a grant must be the bootstrap account itself. A former
// co-owner becoming primary must sign in again before inheriting that power.
const currentMember = `(m.role<>'owner' OR
  COALESCE((SELECT ownerId FROM studio_co_owners WHERE memberId=m.id), m.id)=?)`
const primaryId = (env: Env) => (env.LOCAL_DOCS || /^[1-9]\d*$/.test(env.OWNER_ID) ? env.OWNER_ID : null)
export async function findMember(env: Env, id: string) {
  return env.DB.prepare(`SELECT m.* FROM members m WHERE m.id=? AND ${currentMember}`)
    .bind(id, primaryId(env))
    .first<Member>()
}
export async function sessionMember(req: Request, env: Env): Promise<Member | null> {
  if (env.LOCAL_DOCS) return findMember(env, 'local')
  const value = cookie(req, 'studio')
  if (!value) return null
  return env.DB.prepare(
    `SELECT m.* FROM sessions s JOIN members m ON m.id=s.memberId
     WHERE hash=? AND expires>? AND kind='web' AND ${currentMember}`,
  )
    .bind(await digest(value), Date.now(), primaryId(env))
    .first<Member>()
}
async function endSession(req: Request, env: Env) {
  const value = cookie(req, 'studio')
  if (value)
    await env.DB.prepare("DELETE FROM sessions WHERE hash=? AND kind='web'")
      .bind(await digest(value))
      .run()
}
export const publicProfile = ({ id, login, role }: Member) => ({ id, login, role })
export async function auth(req: Request, env: Env) {
  const url = new URL(req.url)
  if (env.LOCAL_DOCS) throw new HttpError(403, 'Sign-in is only enabled on the hosted workspace.')
  if (url.pathname === '/auth/logout' && req.method === 'POST') {
    await endSession(req, env)
    return new Response(null, { status: 204, headers: { 'Set-Cookie': setCookie('studio', '', 0) } })
  }
  if (req.method !== 'GET') throw new HttpError(405, 'Unsupported method.')
  if (!env.CLIENT_ID || !env.CLIENT_SECRET || !/^[1-9]\d*$/.test(env.OWNER_ID))
    throw new HttpError(503, 'GitHub sign-in is not configured yet.')
  const callback = env.ORIGIN + '/auth/callback'
  if (url.pathname === '/auth/github') {
    const next = url.searchParams.get('next') ?? '/'
    if (
      next !== '/' &&
      !isSessionLink(next) &&
      (!next.startsWith('/authorize?') || next.length > 8192 || /[\r\n]/.test(next))
    )
      throw new HttpError(400, 'Invalid return path.')
    const state = random(),
      verifier = random()
    await env.DB.batch([
      env.DB.prepare('DELETE FROM login WHERE expires<=?').bind(Date.now()),
      env.DB.prepare('DELETE FROM sessions WHERE expires<=?').bind(Date.now()),
      env.DB.prepare('INSERT INTO login(state,verifier,expires,next) VALUES (?,?,?,?)').bind(
        await digest(state),
        verifier,
        Date.now() + 600000,
        next,
      ),
    ])
    const params = new URLSearchParams({
      client_id: env.CLIENT_ID,
      redirect_uri: callback,
      state,
      code_challenge_method: 'S256',
      code_challenge: await digest(verifier),
    })
    return redirect('https://github.com/login/oauth/authorize?' + params, setCookie('login', state, 600))
  }
  if (url.pathname !== '/auth/callback') throw new HttpError(404, 'Unknown sign-in route.')
  const state = url.searchParams.get('state'),
    code = url.searchParams.get('code')
  if (!state || state !== cookie(req, 'login') || !code)
    throw new HttpError(400, 'Sign-in was cancelled or expired. Return to Studio to try again.')
  const flow = await env.DB.prepare('DELETE FROM login WHERE state=? AND expires>? RETURNING verifier,next')
    .bind(await digest(state), Date.now())
    .first<{ verifier: string; next: string }>()
  if (!flow) throw new HttpError(400, 'This login has expired.')
  // Only a valid, browser-bound switch may end the previous web session.
  await endSession(req, env)
  const response = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    // Workers supports manual redirect handling. Never forward the client
    // secret to another URL. A redirect is rejected by the response.ok check.
    redirect: 'manual',
    headers: { Accept: 'application/json', 'User-Agent': 'Studiowick' },
    body: new URLSearchParams({
      code,
      client_id: env.CLIENT_ID,
      client_secret: env.CLIENT_SECRET,
      redirect_uri: callback,
      code_verifier: flow.verifier,
    }),
  })
  const token = response.ok && ((await response.json()) as { access_token?: string }).access_token
  if (!token) throw new HttpError(401, 'GitHub declined this sign-in.')
  const { id, login } = await githubProfile(env, { userToken: token })
  // Membership follows immutable numeric GitHub IDs, never self-asserted logins.
  if (id === env.OWNER_ID)
    await env.DB.batch([
      // The active primary's grants survive sign-in. Previous owners and
      // grants issued by a previous primary lose membership on transfer.
      env.DB.prepare(
        `DELETE FROM members WHERE role='owner' AND id<>?
         AND id NOT IN (SELECT memberId FROM studio_co_owners WHERE ownerId=?)`,
      ).bind(id, id),
      // Promote an existing member in place to preserve their private notes.
      // Fresh credentials are required even for a co-owner becoming primary.
      env.DB.prepare(
        `DELETE FROM sessions WHERE memberId=? AND memberId IN
         (SELECT id FROM members WHERE role<>'owner' UNION SELECT memberId FROM studio_co_owners)`,
      ).bind(id),
      env.DB.prepare(
        `INSERT INTO members(id,login,role) VALUES (?,?,'owner') ON CONFLICT(id) DO UPDATE SET
         login=excluded.login, role='owner',
         epoch=CASE WHEN members.role='owner' AND members.id NOT IN (SELECT memberId FROM studio_co_owners)
           THEN members.epoch ELSE excluded.epoch END`,
      ).bind(id, login),
      env.DB.prepare('DELETE FROM studio_co_owners WHERE memberId=?').bind(id),
    ])
  const user = await findMember(env, id)
  if (!user?.epoch) return redirect('/?denied', setCookie('login', '', 0), setCookie('studio', '', 0))
  const value = random(),
    ttl = 8 * 60 * 60
  // Do not issue a session across a concurrent ownership change.
  const [, issued] = await env.DB.batch([
    env.DB.prepare('UPDATE members SET login=? WHERE id=? AND epoch=?').bind(login, id, user.epoch),
    env.DB.prepare(
      `INSERT INTO sessions(hash,memberId,expires,kind) SELECT ?,id,?,'web' FROM members WHERE id=? AND epoch=?`,
    ).bind(await digest(value), Date.now() + ttl * 1000, id, user.epoch),
  ])
  if (!issued.meta.changes) return redirect('/?denied', setCookie('login', '', 0), setCookie('studio', '', 0))
  return redirect(flow.next, setCookie('login', '', 0), setCookie('studio', value, ttl))
}

export async function team(req: Request, env: Env, actor: Member) {
  const primary = actor.role === 'owner' && actor.id === primaryId(env)
  if (req.method === 'GET')
    return json({
      isPrimary: primary || undefined,
      members: (
        await env.DB.prepare(`SELECT id,login,role FROM members m WHERE ${currentMember} ORDER BY login`)
          .bind(primaryId(env))
          .all()
      ).results,
    })
  requireRole(actor, 'owner')
  const { login, role, id } = await body(req)
  if (
    req.method !== 'DELETE' &&
    (!roles.some((candidate) => candidate === role) || (role === 'owner' && req.method !== 'PATCH'))
  )
    throw new HttpError(400, 'Choose a team role.')
  if (req.method === 'POST') {
    if (typeof login !== 'string' || !/^[a-z\d][a-z\d-]{0,38}$/i.test(login))
      throw new HttpError(400, 'Enter a GitHub username.')
    const user = env.LOCAL_DOCS
      ? { id: 'preview-' + login.toLowerCase(), login }
      : await githubProfile(env, { login })
    if (
      user.id === env.OWNER_ID ||
      (await env.DB.prepare('SELECT id FROM members WHERE login=? OR id=?').bind(user.login, user.id).first())
    )
      throw new HttpError(409, 'Already a member. Check the username or existing role.')
    await env.DB.batch([
      env.DB.prepare('INSERT INTO members(id,login,role) VALUES (?,?,?)').bind(user.id, user.login, role),
      auditStatement(env, actor, 'added', user.login + ' as ' + role, '#/team'),
    ])
    return json({ ...user, role }, 201)
  }
  if (typeof id !== 'string' || !['PATCH', 'DELETE'].includes(req.method))
    throw new HttpError(400, 'Choose a team member.')
  const target = await findMember(env, id)
  const remove = req.method === 'DELETE'
  const promote = !remove && role === 'owner'
  if (
    !target?.epoch ||
    id === actor.id ||
    id === env.OWNER_ID ||
    (target.role === 'owner' && (!primary || remove || promote)) ||
    (promote && !primary)
  )
    throw new HttpError(403, 'Cannot change this membership.')
  // Grant and demotion triggers invalidate old credentials without deleting
  // the member. Pin the target epoch so a stale request cannot act on a new grant.
  if (promote) {
    const granted = await env.DB.prepare(
      `INSERT INTO studio_co_owners(memberId,ownerId)
       SELECT id,? FROM members WHERE id=? AND epoch=? AND role<>'owner'`,
    )
      .bind(actor.id, id, target.epoch)
      .run()
    if (!granted.meta.changes) throw new HttpError(409, 'Membership changed. Refresh the team and try again.')
    return json({ ok: true })
  }
  const [changed] = await env.DB.batch([
    remove
      ? env.DB.prepare("DELETE FROM members WHERE id=? AND epoch=? AND role<>'owner'").bind(id, target.epoch)
      : env.DB.prepare('UPDATE members SET role=? WHERE id=? AND epoch=? AND role=?').bind(
          role,
          id,
          target.epoch,
          target.role,
        ),
    auditStatement(
      env,
      actor,
      remove ? 'removed' : 'changed access for',
      target.login + (remove ? '' : ' to ' + role),
      '#/team',
    ),
  ])
  if (!changed.meta.changes) throw new HttpError(409, 'Membership changed. Refresh the team and try again.')
  return json({ ok: true })
}
