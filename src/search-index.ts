import { Buffer } from 'node:buffer'
import { cachedCollection } from './doc-cache.ts'
import { loadCollection } from './documents.ts'
import { headings } from './sections.ts'
import { type Manifest, prefix } from './session-core.ts'
import { sessionRows } from './session-search.ts'
import { selectedSummary } from './session-version.ts'
import type { SearchEntry } from './search-types.ts'
import { type Env, HttpError } from './shared.ts'
import { allTasks } from './tasks.ts'

// Internal bucket names are single FTS tokens. The additional "sessions"
// token lets an authorized search hit every recording with one posting list.
const sessionKey = (id: string) => 's' + Buffer.from(id).toString('hex').toUpperCase()
type State = { ticket: string; revision: string | null }
async function state(db: D1Database, bucket: string) {
  return db.prepare('SELECT ticket, revision FROM studio_search_state WHERE bucket=?').bind(bucket).first<State>()
}

const invalid = () => new HttpError(503, 'The search index changed. Please retry.')
const remove = (db: D1Database, bucket: string) =>
  db.prepare('DELETE FROM studio_passages WHERE bucket MATCH ?').bind(bucket)

export function retireSearch(db: D1Database, id: string) {
  const bucket = sessionKey(id)
  return [remove(db, bucket), db.prepare('DELETE FROM studio_search_state WHERE bucket=?').bind(bucket)]
}

// Notes are meaningful only for the currently selected recommendation. Copy
// its cue and versioned item ID, never a note from a superseded generated run.
function appendNotes(db: D1Database, id: string, memberId?: string, ticket?: string) {
  return db
    .prepare(
      `
    INSERT INTO studio_passages(title,heading,body,keywords,bucket,kind,itemId,meta,memberId)
    SELECT p.title,p.heading,r.note,'',p.bucket,'note',p.itemId,p.meta,r.memberId
    FROM studio_passages p JOIN design_reviews r ON r.sessionId=p.itemId AND r.itemId=json_extract(p.meta,'$.itemId')
    WHERE p.bucket MATCH ? AND p.kind='review' AND p.itemId=? AND r.note<>'' AND (? IS NULL OR r.memberId=?)
    AND (? IS NULL OR EXISTS(SELECT 1 FROM studio_search_state WHERE bucket=? AND ticket=?))`,
    )
    .bind(sessionKey(id), id, memberId ?? null, memberId ?? null, ticket ?? null, sessionKey(id), ticket ?? null)
}
export function refreshNotes(db: D1Database, id: string, memberId: string) {
  return [
    db
      .prepare("DELETE FROM studio_passages WHERE bucket MATCH ? AND kind='note' AND memberId=?")
      .bind(sessionKey(id), memberId),
    appendNotes(db, id, memberId),
  ]
}

// Keep large transcripts out of a single D1 value and stay below the
// parameter limit. A ticket makes a stale or concurrent refresh a no-op.
function groups(entries: SearchEntry[]) {
  const chunks: string[] = []
  let group: string[] = []
  let size = 0
  for (const entry of entries) {
    // Index a parent title once. Keep it for display on every child result.
    const row = JSON.stringify(
      ['transcript', 'summary', 'review', 'comment'].includes(entry.kind) ||
        (entry.kind === 'document' && !entry.keywords)
        ? { ...entry, title: '', meta: { ...entry.meta, displayTitle: entry.title } }
        : entry,
    )
    const bytes = Buffer.byteLength(row) + 1
    if (size + bytes > 100_000 && group.length) {
      chunks.push('[' + group.join(',') + ']')
      group = []
      size = 0
    }
    group.push(row)
    size += bytes
  }
  if (group.length) chunks.push('[' + group.join(',') + ']')
  return chunks
}

async function replace(
  db: D1Database,
  bucket: string,
  prior: State | null,
  revision: string,
  entries: SearchEntry[],
  id?: string,
) {
  const token = crypto.randomUUID()
  const guard = 'EXISTS (SELECT 1 FROM studio_search_state WHERE bucket=? AND ticket=?)'
  const statements = [
    db
      .prepare(
        `INSERT INTO studio_search_state(bucket,revision,ticket)
      SELECT ?,?,? WHERE (? IS NULL OR EXISTS(
        SELECT 1 FROM design_sessions s WHERE s.id=? AND NOT EXISTS
          (SELECT 1 FROM design_session_deletions d WHERE d.id=s.id)))
      ON CONFLICT(bucket) DO UPDATE SET revision=excluded.revision,ticket=excluded.ticket
      WHERE studio_search_state.ticket=?`,
      )
      .bind(bucket, revision, token, id ?? null, id ?? null, prior?.ticket ?? null),
    db.prepare('DELETE FROM studio_passages WHERE bucket MATCH ? AND ' + guard).bind(bucket, bucket, token),
  ]
  const insert =
    db.prepare(`INSERT INTO studio_passages(title,heading,body,keywords,bucket,kind,itemId,meta,memberId)
    SELECT json_extract(value,'$.title'), coalesce(json_extract(value,'$.heading'),''),
      json_extract(value,'$.body'),coalesce(json_extract(value,'$.keywords'),''),?,
      json_extract(value,'$.kind'),json_extract(value,'$.id'),coalesce(json_extract(value,'$.meta'),'{}'),''
    FROM json_each(?) WHERE ${guard}`)
  for (const chunk of groups(entries))
    statements.push(insert.bind(id ? 'sessions ' + bucket : bucket, chunk, bucket, token))
  if (id) statements.push(appendNotes(db, id, undefined, token))
  const results = await db.batch(statements)
  if (!results[0].meta.changes && (await state(db, bucket))?.revision !== revision) throw invalid()
}

type Page = Awaited<ReturnType<typeof loadCollection>>['documents'][number]
function documentRows(page: Page): SearchEntry[] {
  const { path, title, text, status } = page
  const parts = headings(text)
  const rows: SearchEntry[] = []
  function add(start: number, end: number, section?: string) {
    const body = text
      .slice(start, end)
      .replace(/<!--[^]*?-->/g, '')
      .trim()
    if (!body) return
    rows.push({
      kind: 'document',
      id: path,
      title,
      heading: section,
      body,
      keywords: rows.length ? undefined : [path, status].join(' '),
      meta: { section, status, archived: path.startsWith('docs/archive/') },
    })
  }
  add(0, parts[0]?.start ?? text.length)
  parts.forEach((part, i) => add(part.start, parts[i + 1]?.start ?? text.length, part.name))
  return rows
}

export async function indexDocuments(env: Env) {
  const prior = await state(env.DB, 'documents')
  const snapshot = await cachedCollection(env, loadCollection, prior?.revision ?? null)
  if (!snapshot) throw invalid()
  if (snapshot.unchanged) return snapshot.revision
  const pages = snapshot.documents!
  const revision = env.LOCAL_DOCS ? 'local-' + (await digest(pages.map((d) => d.path + d.sha))) : snapshot.revision
  if (prior?.revision !== revision) {
    const rows = pages.flatMap(documentRows)
    const docs = new Map(pages.map((p) => [p.path, p]))
    const comments = await env.DB.prepare('SELECT thread,actor,text FROM comments ORDER BY id DESC').all<{
      thread: string
      actor: string
      text: string
    }>()
    for (const c of comments.results) {
      const doc = docs.get(c.thread)
      if (doc)
        rows.push({
          kind: 'comment',
          id: doc.path,
          title: doc.title,
          heading: 'Discussion · ' + c.actor,
          body: c.text,
          meta: { status: doc.status, archived: doc.path.startsWith('docs/archive/') },
        })
    }
    await replace(env.DB, 'documents', prior, revision, rows)
  }
  return snapshot.revision
}

async function digest(values: string[]) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(values)))
  return Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, '0')).join('')
}

export async function indexTasks(env: Env) {
  const prior = await state(env.DB, 'tasks')
  if (prior?.revision) return
  const rows: SearchEntry[] = (await allTasks(env)).map((t) => ({
    kind: 'task',
    id: t.id,
    title: t.title,
    heading: [t.id, t.area, t.assignee].filter(Boolean).join(' · '),
    body: [t.description, ...t.notes].filter(Boolean).join('\n'),
    keywords: [t.type, t.status, t.priority, t.docPath, t.section, t.source].join(' '),
    meta: { status: t.status, archived: t.archived },
  }))
  await replace(env.DB, 'tasks', prior, 'current', rows)
}

// A warm query reads IDs and phase markers in D1, not the recording objects.
// After changing a selection marker, the operator queues a forced index job.
export async function indexSessions(env: Env, only?: string, force = false, skip?: (id: string) => void) {
  const files = env.LOCAL_SESSIONS ?? env.SESSION_BUCKET
  if (!files) return
  const local = !!env.LOCAL_SESSIONS
  const pending = await env.DB.prepare(
    `
    SELECT s.id,s.status,a.status AS phase,i.revision,i.ticket
    FROM design_sessions s LEFT JOIN design_session_summaries a ON s.id=a.sessionId
    LEFT JOIN studio_search_state i ON i.bucket='s'||hex(s.id)
    WHERE (? IS NULL OR s.id=?) AND NOT EXISTS (SELECT 1 FROM design_session_deletions d WHERE d.id=s.id)
      AND (?=1 OR i.revision IS NULL OR (i.revision NOT IN ('approved','topics') AND i.revision<>CASE
        WHEN s.status<>'ready' THEN 'audio' WHEN a.status='ready' THEN 'summary'
        WHEN a.status IS NULL THEN 'legacy' ELSE 'transcript' END))
    ORDER BY s.recordedAt DESC`,
  )
    .bind(only ?? null, only ?? null, Number(local || force))
    .all<{ id: string; status: string; phase: string | null; revision: string | null; ticket: string | null }>()
  for (const row of pending.results) {
    const { id } = row
    try {
      const base = prefix(id)
      const bucket = sessionKey(id)
      if (local && !(await files.head(base + 'audio.m4a'))) {
        if (row.ticket) await env.DB.batch(retireSearch(env.DB, id))
        continue
      }
      const ready = local ? !!(await files.head(base + 'transcript.json')) : row.status === 'ready'
      const file = ready ? await selectedSummary(files, base) : 'summary.json'
      const summary =
        ready &&
        (file !== 'summary.json' ||
          row.phase === 'ready' ||
          ((local || !row.phase) && !!(await files.head(base + 'summary.json'))))
      const phase = summary ? 'summary' : ready ? 'transcript' : 'audio'
      const revision =
        file === 'topics.json'
          ? 'topics'
          : file === 'generated.json'
            ? 'approved'
            : !row.phase && ready
              ? 'legacy-' + phase
              : phase
      if (!local && !force && row.revision === revision) continue
      const manifest = await env.DB.prepare('SELECT manifest FROM design_sessions WHERE id=?')
        .bind(id)
        .first<string>('manifest')
      if (!manifest) continue
      const rows = await sessionRows(files, JSON.parse(manifest) as Manifest, phase, file)
      const version = local ? 'local-' + (await digest(rows.map((r) => JSON.stringify(r)))) : revision
      if (!force && version === row.revision) continue
      const prior = row.ticket === null ? null : { ticket: row.ticket, revision: row.revision }
      await replace(env.DB, bucket, prior, version, rows, id)
    } catch (error) {
      if (!skip) throw error
      skip(id)
    }
  }
}
