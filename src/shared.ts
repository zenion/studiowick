export const roles = ['viewer', 'contributor', 'lead', 'owner'] as const
export type Role = (typeof roles)[number]
export type Member = { id: string; login: string; role: Role; epoch?: string }
export type DocumentCommit = { sha: string; author: string; at: string; message: string }
export type DocumentChange = { sha: string; at: string; message: string; paths: string[] }
export type Env = {
  DB: D1Database
  REPO: string
  BRANCH: string
  APP_ID: string
  INSTALLATION_ID: string
  PRIVATE_KEY: string
  CLIENT_ID: string
  CLIENT_SECRET: string
  OWNER_ID: string
  STUDIO_NAME?: string
  ORIGIN: string
  RECORDER?: Pick<Fetcher, 'fetch'>
  SESSION_BUCKET?: R2Bucket
  SESSION_QUEUE?: Queue<import('./session-queue.ts').SessionJob>
  SESSION_REVIEWERS?: string
  SESSION_IDENTITIES?: string
  AI?: Ai
  SESSION_SUMMARIES?: string
  OPENAI_API_KEY?: string
  LOCAL_SESSIONS?: import('./design-sessions.ts').SessionFiles
  DOCS_WEBHOOK_SECRET?: string
  ASSETS?: { fetch(req: Request): Promise<Response> }
  // Only the loopback Node adapter can install this binding.
  LOCAL_DOCS?: {
    list(): Promise<string[]>
    read(path: string): Promise<Uint8Array | null>
    history?(path: string): Promise<DocumentCommit[]>
    recent?(paths: string[], limit: number): Promise<DocumentChange[]>
  }
}

export class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export function requireRole(member: Member, minimum: Role) {
  if (!roles.includes(member.role) || roles.indexOf(member.role) < roles.indexOf(minimum))
    throw new HttpError(403, 'This action needs ' + minimum + ' access.')
}

export const json = (data: unknown, status = 200) => Response.json(data, { status })

export async function body(req: Request) {
  if (req.headers.get('content-type')?.split(';')[0].trim() !== 'application/json')
    throw new HttpError(415, 'Use a JSON request.')
  let data: unknown
  try {
    data = await req.json()
  } catch {
    throw new HttpError(400, 'Invalid JSON.')
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, 'Expected an object.')
  return data as Record<string, unknown>
}

export function auditStatement(env: Env, member: Member, action: string, subject: string, link = '') {
  return env.DB.prepare('INSERT INTO activity(actor, action, subject, link, at) VALUES (?, ?, ?, ?, ?)').bind(
    member.login,
    action,
    subject,
    link,
    new Date().toISOString(),
  )
}
export async function audit(env: Env, member: Member, action: string, subject: string, link = '') {
  await auditStatement(env, member, action, subject, link).run()
}
