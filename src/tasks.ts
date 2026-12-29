import { z } from 'zod'
import { body, type Env, HttpError, json, type Member, requireRole } from './shared.ts'
import type { Task, TaskEvent } from './search.ts'

const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .refine((s) => !s.includes('\0'), 'Remove null characters')
const path = text(300).refine(
  (s) =>
    !s ||
    (/^docs\/[^\\?#:]+\.md$/.test(s) &&
      [...s].every((char) => char.charCodeAt(0) >= 32) &&
      s.split('/').every((part) => part && !part.startsWith('.') && part.trim() === part)),
  'Use a Markdown file path under docs/',
)
export const idSchema = z.string().regex(/^SW-[1-9]\d{0,14}$/, 'Use a task ID like SW-1')
const fields = z.strictObject({
  title: text(240).min(1, 'Enter a title'),
  description: text(16000).optional(),
  type: z.enum(['bug', 'feature', 'idea', 'task']).optional(),
  status: z.enum(['inbox', 'todo', 'in_progress', 'done']).optional(),
  priority: z.enum(['none', 'low', 'medium', 'high']).optional(),
  area: text(80).optional(),
  assignee: text(80).optional(),
  docPath: path.optional(),
  section: text(360).optional(),
})
export const captureSchema = fields.extend({
  requestId: text(128).min(1).optional(),
  allowDuplicate: z.boolean().optional(),
})
export const updateSchema = fields.partial().extend({
  archived: z.boolean().optional(),
  note: text(4000).optional(),
  version: z.int().positive(),
})
export const filters = updateSchema.pick({
  type: true,
  status: true,
  area: true,
  priority: true,
  archived: true,
  assignee: true,
  docPath: true,
})

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const check = schema.safeParse(value)
  if (check.success) return check.data
  const issue = check.error.issues[0]
  throw new HttpError(400, [...issue.path, issue.message].join(' · '))
}

const selected = `SELECT
  t.id, t.title, t.description, t.type, t.status, t.priority, t.area, t.docPath, t.section,
  t.source, t.archived, t.version, t.createdAt, t.updatedAt, coalesce(m.login,'') assignee,
  (SELECT json_group_array(note ORDER BY version DESC)
    FROM task_history WHERE taskId=t.id AND note <> '') notes
  FROM tasks t LEFT JOIN members m ON m.id=t.assigneeId`
type Row = Omit<Task, 'id' | 'archived' | 'notes'> & { id: number; archived: number; notes: string }
const asTask = (r: Row): Task => ({
  ...r,
  id: 'SW-' + r.id,
  archived: !!r.archived,
  notes: JSON.parse(r.notes),
})

export async function allTasks(env: Env): Promise<Task[]> {
  const result = await env.DB.prepare(selected + ' ORDER BY t.updatedAt DESC, t.id DESC').all<Row>()
  return result.results.map(asTask)
}

export async function getTask(env: Env, id: string): Promise<Task> {
  const key = Number(parse(idSchema, id).slice(3))
  const [row, events] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(selected + ' WHERE t.id=?').bind(key),
    env.DB.prepare('SELECT at, source, changes, note FROM task_history WHERE taskId=? ORDER BY version DESC').bind(
      key,
    ),
  ])
  if (!row.results.length) throw new HttpError(404, id + ' does not exist.')
  const task = asTask(row.results[0] as Row)
  task.history = events.results.map((e) => ({
    at: String(e.at),
    source: String(e.source),
    changes: JSON.parse(String(e.changes)),
    note: String(e.note),
  }))
  return task
}

// A few related words alone should not interrupt a quick capture. Keep exact,
// completed and likely matches visible and leave all changes up to the author.
const filler = new Set(
  'a an the and when at on in of to for is after with bug fix task add idea feature studiowick'.split(' '),
)
function titleKey(title: string) {
  const folded = title.normalize('NFKC').toLowerCase()
  const words = folded.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
  const keywords = new Set(words.filter((word) => !filler.has(word)))
  const numbers = words
    .filter((word) => /\d/.test(word))
    .sort()
    .join(' ')
  return { normalized: words.join(' ') || folded, keywords, numbers }
}

type Title = { id: number; title: string; archived: number; version: number }
async function related(env: Env, title: string, rows: Title[]) {
  const wanted = titleKey(title)
  const exact: number[] = []
  const similar: { id: number; score: number }[] = []
  for (const row of rows) {
    if (row.archived) continue
    const key = titleKey(row.title)
    if (key.normalized === wanted.normalized) {
      exact.push(row.id)
      continue
    }
    if (key.numbers !== wanted.numbers) continue
    const common = [...key.keywords].filter((w) => wanted.keywords.has(w)).length
    const total = key.keywords.size + wanted.keywords.size - common
    if (common >= 3 && common / total >= 0.7) similar.push({ id: row.id, score: common / total })
  }
  if (!exact.length && !similar.length) return null
  const ids = (exact.length ? exact : similar.sort((a, b) => b.score - a.score).map((x) => x.id)).slice(0, 3)
  const matches = await env.DB.prepare(selected + ' WHERE t.id IN (' + ids.map(() => '?').join(',') + ')')
    .bind(...ids)
    .all<Row>()
  const candidates = matches.results
    .map(asTask)
    .sort((a, b) => ids.indexOf(Number(a.id.slice(3))) - ids.indexOf(Number(b.id.slice(3))))
  return { outcome: exact.length ? ('duplicate' as const) : ('similar' as const), candidates }
}

async function assignee(env: Env, login: string) {
  if (!login) return { id: null, login: '' }
  const member = await env.DB.prepare('SELECT id,login FROM members WHERE login=? COLLATE NOCASE')
    .bind(login)
    .first<{ id: string; login: string }>()
  if (!member) throw new HttpError(400, 'Assign this task to a current team member.')
  return member
}

const properties = [
  'title',
  'description',
  'type',
  'status',
  'priority',
  'area',
  'assignee',
  'docPath',
  'section',
] as const
type Fields = Pick<Task, (typeof properties)[number]>

// Every successful write assigns a unique key to its task. If the guarded write
// affected no rows, neither dependent insert can see that key. All three writes
// run in one D1 transaction, including the audit log.
function record(env: Env, member: Member, key: string, action: string, changes: TaskEvent['changes'], note = '') {
  return [
    env.DB.prepare(
      `INSERT INTO task_history (taskId, version, at, source, changes, note)
        SELECT id, version, updatedAt, ?, ?, ? FROM tasks WHERE writeKey=?`,
    ).bind(member.login, JSON.stringify(changes), note, key),
    env.DB.prepare(
      `INSERT INTO activity (actor,action,subject,link,at)
        SELECT ?, ?, 'SW-' || id || ' · ' || title, '#/tasks/SW-' || id, updatedAt FROM tasks WHERE writeKey=?`,
    ).bind(member.login, action, key),
  ]
}

async function hash(fields: Fields) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(fields)))
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function createTask(env: Env, member: Member, input: unknown) {
  requireRole(member, 'contributor')
  const { requestId, allowDuplicate, ...values } = parse(captureSchema, input)
  const data: Fields = {
    title: values.title,
    description: values.description ?? '',
    type: values.type ?? 'task',
    status: values.status ?? 'inbox',
    priority: values.priority ?? 'none',
    area: values.area ?? '',
    assignee: values.assignee ?? '',
    docPath: values.docPath ?? '',
    section: values.section ?? '',
  }
  if (data.section && !data.docPath) throw new HttpError(400, 'Choose a document for this heading.')
  const fingerprint = requestId ? await hash(data) : null
  const key = crypto.randomUUID()

  // The total of task versions is a monotonic revision. If another request
  // changes the snapshot while we're matching titles, re-evaluate before saving.
  for (let attempt = 0; attempt < 4; attempt++) {
    const [snapshot, replay] = await env.DB.batch<Record<string, unknown>>([
      env.DB.prepare('SELECT id,title,version,archived FROM tasks ORDER BY updatedAt DESC, id DESC'),
      env.DB.prepare('SELECT id, fingerprint FROM tasks WHERE createdBy=? AND requestId=?').bind(
        member.id,
        requestId ?? null,
      ),
    ])
    const previous = replay.results[0]
    if (previous) {
      if (fingerprint !== previous.fingerprint)
        throw new HttpError(409, 'Use a new request ID for a different task.')
      return { outcome: 'replayed' as const, task: await getTask(env, 'SW-' + previous.id) }
    }
    const rows = snapshot.results as Title[]
    if (!allowDuplicate) {
      const duplicate = await related(env, data.title, rows)
      if (duplicate) return duplicate
    }
    const assigned = await assignee(env, data.assignee)
    const changes: TaskEvent['changes'] = {}
    for (const prop of properties) {
      changes[prop] = { from: null, to: prop === 'assignee' ? assigned.login : data[prop] }
    }
    const stamp = new Date().toISOString()
    const revision = rows.reduce((sum, row) => sum + row.version, 0)
    const [created] = await env.DB.batch<{ id: number }>([
      env.DB.prepare(
        `INSERT INTO tasks (title,description,type,status,priority,area,assigneeId,
          docPath,section,source,createdAt,updatedAt,writeKey,createdBy,requestId,fingerprint)
          SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?
          WHERE coalesce((SELECT sum(version) FROM tasks),0)=? RETURNING id`,
      ).bind(
        data.title,
        data.description,
        data.type,
        data.status,
        data.priority,
        data.area,
        assigned.id,
        data.docPath,
        data.section,
        member.login,
        stamp,
        stamp,
        key,
        member.id,
        requestId ?? null,
        fingerprint,
        revision,
      ),
      ...record(env, member, key, 'created task', changes),
    ])
    if (created.results.length) {
      return { outcome: 'created' as const, task: await getTask(env, 'SW-' + created.results[0].id) }
    }
  }
  throw new HttpError(409, 'Another capture changed the board. Retry the same request.')
}

export async function updateTask(env: Env, member: Member, id: string, input: unknown) {
  requireRole(member, 'contributor')
  const { version, note, ...patch } = parse(updateSchema, input)
  if (!note && !Object.keys(patch).length) throw new HttpError(400, 'Change a field or add a note.')
  const current = await getTask(env, id)
  const stale = () => new HttpError(409, id + ' changed since you opened it. Reload it before saving.')
  if (current.version !== version) throw stale()
  const next = { ...current, ...patch }
  if (next.docPath !== current.docPath && patch.section === undefined) next.section = ''
  if (next.section && !next.docPath) throw new HttpError(400, 'Choose a document for this heading.')
  const assigned = await assignee(env, next.assignee)
  next.assignee = assigned.login
  const changes: TaskEvent['changes'] = {}
  for (const prop of [...properties, 'archived'] as const) {
    if (current[prop] !== next[prop]) changes[prop] = { from: current[prop], to: next[prop] }
  }
  if (!Object.keys(changes).length && !note) return current
  const key = crypto.randomUUID()
  const action = changes.archived
    ? next.archived
      ? 'archived task'
      : 'restored task'
    : note && !Object.keys(changes).length
      ? 'commented on'
      : 'updated task'
  const [changed] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE tasks SET title=?,description=?,type=?,status=?,priority=?,area=?,assigneeId=?,
        docPath=?,section=?,archived=?,updatedAt=?,writeKey=?,version=version+1
        WHERE id=? AND version=? RETURNING id`,
    ).bind(
      next.title,
      next.description,
      next.type,
      next.status,
      next.priority,
      next.area,
      assigned.id,
      next.docPath,
      next.section,
      Number(next.archived),
      new Date().toISOString(),
      key,
      Number(id.slice(3)),
      version,
    ),
    ...record(env, member, key, action, changes, note),
  ])
  if (!changed.results.length) throw stale()
  return getTask(env, id)
}

export async function tasks(req: Request, env: Env, member: Member): Promise<Response> {
  const match = /^\/api\/tasks(?:\/(SW-\d+))?$/.exec(new URL(req.url).pathname)
  if (!match) throw new HttpError(404, 'Task route not found.')
  const id = match[1]
  if (req.method === 'GET') return json(id ? await getTask(env, id) : { tasks: await allTasks(env) })
  requireRole(member, 'contributor')
  if (req.method === 'POST' && !id) {
    const result = await createTask(env, member, await body(req))
    if ('candidates' in result)
      return json({ ...result, error: 'Check existing tasks before creating another.' }, 409)
    return json(result.task, result.outcome === 'created' ? 201 : 200)
  }
  if (req.method === 'PATCH' && id) return json(await updateTask(env, member, id, await body(req)))
  throw new HttpError(405, 'Method not allowed.')
}
