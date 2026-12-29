import { z } from 'zod'
import { body, HttpError, json, type Env, type Member } from './shared.ts'
import { checkedNarrative, sessionId, listing, prefix, manifestSchema, type Manifest } from './session-core.ts'
import { isDeleted, purgeFiles } from './session-cleanup.ts'
import { refreshNotes, retireSearch } from './search-index.ts'
import { selectedSummary } from './session-version.ts'
import type { Cue, SessionListing, Review, SessionDetail, SummaryItem } from './session-types.ts'

// The local adapter exposes the same read-only subset. Never accept a user-supplied object key.
export type SessionFiles = {
  head(key: string): Promise<{ size: number } | null>
  get(
    key: string,
    options?: { range: { offset: number; length: number } },
  ): Promise<{ body: ReadableStream<Uint8Array>; text(): Promise<string> } | null>
}

export function sessionAccess(env: Env, me: Member) {
  return (
    !!(env.SESSION_BUCKET || env.LOCAL_SESSIONS) &&
    (me.role === 'owner' ||
      (me.role !== 'viewer' &&
        env.SESSION_REVIEWERS?.split(',')
          .map((id) => id.trim())
          .includes(me.id) === true))
  )
}

export type SummaryStatus = Exclude<SessionListing['status'], 'processing' | 'prepared' | 'failed'>
export type SessionRow = {
  manifest: string
  total: number
  completed: number
  status: 'prepared' | 'processing' | 'ready' | 'failed'
  summaryStatus?: SummaryStatus | null
}
export async function registerSession(db: D1Database, m: Manifest) {
  const info = listing(m)
  const serialized = JSON.stringify(m)
  await db
    .prepare(
      'INSERT OR IGNORE INTO design_sessions (id,recordedAt,manifest,total) SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM design_session_deletions WHERE id=?)',
    )
    .bind(m.id, info.recordedAt, serialized, info.total, m.id)
    .run()
  const row = await db.prepare('SELECT * FROM design_sessions WHERE id=?').bind(m.id).first<SessionRow>()
  if (!row) throw Error('Session registration failed.')
  if (row.manifest !== serialized) {
    // Changing identity settings applies to future imports. Never relabel saved
    // sessions or break queue re-delivery because an account changed names.
    function original(manifest: string) {
      const raw = JSON.parse(manifest)
      for (const s of raw.speakers) s.name = s.discordName ?? s.name
      return JSON.stringify(manifestSchema.parse(raw))
    }
    if (original(row.manifest) !== original(serialized)) throw Error('A different session already uses this ID.')
  }
  return row
}
// The original constraint reserves 'ready' for an available transcript.
// Keep that internal flag for downloads and expose the separate review phase.
const describe = (row: SessionRow) =>
  listing(
    JSON.parse(row.manifest),
    row.completed,
    row.status === 'ready' ? (row.summaryStatus ?? 'transcribed') : row.status,
  )

async function summaryKey(files: SessionFiles, base: string) {
  return base + (await selectedSummary(files, base))
}

// Before review phases were indexed, transcripts and summaries shared one
// status. Resolve those older recordings from their files, also in preview.
async function legacyStatus(files: SessionFiles, base: string): Promise<SummaryStatus> {
  if (await files.head(await summaryKey(files, base))) return 'ready'
  if ((await files.head(base + 'transcript.json'))?.size === 2) return 'no_speech'
  if (await files.head(base + 'generated-error.json')) return 'summary_failed'
  if (await files.head(base + 'generated-claim.json')) return 'summarizing'
  return 'transcribed'
}
const missing = () => new HttpError(404, 'Session unavailable.')

async function removeSession(req: Request, env: Env, id: string) {
  const confirmation = z.strictObject({ confirm: z.literal(id) }).safeParse(await body(req))
  if (!confirmation.success || new URL(req.url).search) throw new HttpError(400, 'Confirm the session ID.')
  // Admit only published registrations, even if there happen to be other
  // objects in the bucket. The ID remains retired across retries and late jobs.
  const [marked] = await env.DB.batch([
    env.DB.prepare(
      'INSERT OR IGNORE INTO design_session_deletions(id) SELECT id FROM design_sessions WHERE id=?',
    ).bind(id),
    ...retireSearch(env.DB, id),
  ])
  if (!marked.meta.changes && !(await isDeleted(env.DB, id))) throw missing()
  try {
    await purgeFiles(env.SESSION_BUCKET!, id)
    // The dependent tables cascade. Keep the row available for an
    // owner-only retry until the last storage deletion has succeeded.
    await env.DB.prepare('DELETE FROM design_sessions WHERE id=?').bind(id).run()
  } catch {
    throw new HttpError(503, 'Cleanup incomplete. Retry deletion.')
  }
  return json({ ok: true })
}
const reviewBody = z.object({
  itemId: z.string().regex(/^(item|generated|topic)-\d+$/),
  selected: z.boolean(),
  note: z.string().max(4000),
})

const recorderStatus = z.object({
  state: z.enum(['offline', 'starting', 'ready', 'recording', 'saving', 'blocked', 'failed', 'stopping']),
})
export type RecorderState = z.infer<typeof recorderStatus>['state']

async function recorderControl(service: Env['RECORDER'], method: string, action: 'status' | 'wake' | 'sleep') {
  if (!service || method !== (action === 'status' ? 'GET' : 'POST')) throw missing()
  // Build a new request. Do not forward user headers, cookies, parameters or
  // bodies to the recorder, or surface its logs, credentials or server IDs.
  try {
    const response = await service.fetch('https://recorder/' + action, { method, redirect: 'manual' })
    if ([200, 202, 409].includes(response.status)) {
      const status = recorderStatus.parse(await response.json())
      return json(status, response.status)
    }
  } catch {
    // A binding failure may contain private infrastructure details.
  }
  throw new HttpError(502, 'Recorder unavailable.')
}

async function audio(req: Request, files: SessionFiles, key: string) {
  const audio = await files.head(key)
  if (!audio) throw missing()
  const { size } = audio
  const headers = new Headers({
    'Content-Type': 'audio/mp4',
    'Accept-Ranges': 'bytes',
    'Content-Length': String(size),
  })
  if (req.method === 'HEAD') return new Response(null, { headers })
  const range = req.headers.get('range')
  let start = 0,
    end = size - 1
  if (range !== null) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range)
    if (match) {
      start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
      if (match[1] && match[2]) end = Math.min(end, Number(match[2]))
    }
    if (!match || start > end || start >= size || !Number.isSafeInteger(start))
      return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } })
    headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + size)
    headers.set('Content-Length', String(end - start + 1))
  }
  const object = await files.get(key, { range: { offset: start, length: end - start + 1 } })
  if (!object) throw missing()
  return new Response(object.body, { headers, status: range === null ? 200 : 206 })
}

export async function designSessions(req: Request, env: Env, me: Member) {
  const files: SessionFiles | undefined = env.LOCAL_SESSIONS ?? env.SESSION_BUCKET
  if (!files || !sessionAccess(env, me)) throw missing()
  const [, , , id, action, ...extra] = new URL(req.url).pathname.split('/')
  // sessionMember validates both primary and delegated owner grants.
  const hostedOwner = me.role === 'owner' && me.id !== 'local' && !env.LOCAL_DOCS && !env.LOCAL_SESSIONS
  const canDelete = hostedOwner && env.SESSION_BUCKET ? true : undefined
  const recorder = hostedOwner ? env.RECORDER : undefined
  if (id === 'recorder' && !extra.length && (action === 'status' || action === 'wake' || action === 'sleep'))
    return recorderControl(recorder, req.method, action)
  async function resolveStatus(row: SessionRow) {
    if (!env.LOCAL_SESSIONS && (row.status !== 'ready' || row.summaryStatus)) return row
    const base = prefix(JSON.parse(row.manifest).id)
    if (env.LOCAL_SESSIONS) {
      if (!(await files!.head(base + 'audio.m4a'))) return null
      const ready = await files!.head(base + 'transcript.json')
      row.status = ready ? 'ready' : 'prepared'
      row.completed = ready ? row.total : 0
    }
    if (row.status === 'ready' && !action) row.summaryStatus = await legacyStatus(files!, base)
    return row
  }
  const query = `SELECT s.*, d.id AS deleting, a.status AS summaryStatus FROM design_sessions s
    LEFT JOIN design_session_deletions d ON s.id=d.id
    LEFT JOIN design_session_summaries a ON s.id=a.sessionId`
  if (id === undefined && req.method === 'GET') {
    const rows = await env.DB.prepare(
      query + ' WHERE d.id IS NULL OR ?=1 ORDER BY (d.id IS NOT NULL) DESC, s.recordedAt DESC LIMIT 100',
    )
      .bind(canDelete ? 1 : 0)
      .all<SessionRow & { deleting: string | null }>()
    const visible = await Promise.all(
      rows.results.map(async (row) => {
        if (row.deleting) return { ...describe(row), deleting: true }
        const result = await resolveStatus(row)
        return result ? describe(result) : undefined
      }),
    )
    return json({
      sessions: visible.filter(Boolean),
      canDelete,
      recorder: recorder ? true : undefined,
    })
  }
  if (extra.length || !sessionId.safeParse(id).success) throw missing()
  if (req.method === 'DELETE') {
    if (!canDelete || action !== undefined) throw missing()
    return removeSession(req, env, id)
  }
  const row = await env.DB.prepare(query + ' WHERE s.id=? AND d.id IS NULL')
    .bind(id)
    .first<SessionRow>()
  if (!row || !(await resolveStatus(row))) throw missing()
  const base = prefix(id)
  if (action === 'audio' && ['GET', 'HEAD'].includes(req.method)) return audio(req, files, base + 'audio.m4a')
  // Stream the original bytes. In particular, never synthesize a new file from
  // session detail, which also includes linked participants and private notes.
  if (
    (action === 'transcript.vtt' || action === 'transcript.json' || action === 'summary.json') &&
    req.method === 'GET' &&
    row.status === 'ready'
  ) {
    const file = await files.get(action === 'summary.json' ? await summaryKey(files, base) : base + action)
    if (!file) throw missing()
    const vtt = action === 'transcript.vtt'
    return new Response(file.body, {
      headers: {
        'Content-Type': vtt ? 'text/vtt; charset=utf-8' : 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="' + id + (vtt ? '.vtt' : '-' + action) + '"',
      },
    })
  }
  if ((!action && req.method !== 'GET') || (action && (action !== 'review' || req.method !== 'POST')))
    throw missing()
  const file = row.status === 'ready' ? await files.get(await summaryKey(files, base)) : null
  if (row.summaryStatus === 'ready' && !file) row.summaryStatus = 'summary_failed'
  const saved: SummaryItem[] | { summary: unknown; items: SummaryItem[] } | undefined = file
    ? JSON.parse(await file.text())
    : undefined
  const items = Array.isArray(saved) ? saved : (saved?.items ?? [])
  if (action === 'review') {
    const { itemId, selected, note } = reviewBody.parse(await body(req))
    if (!items.some((i) => i.id === itemId)) throw missing()
    await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO design_reviews(sessionId,memberId,itemId,selected,note) VALUES(?,?,?,?,?) ON CONFLICT(sessionId,memberId,itemId) DO UPDATE SET selected=excluded.selected, note=excluded.note',
      ).bind(id, me.id, itemId, Number(selected), note),
      ...refreshNotes(env.DB, id, me.id),
    ])
    return json({ ok: true })
  }
  const reviews: Record<string, Review> = {}
  const result = await env.DB.prepare(
    'SELECT itemId,selected,note FROM design_reviews WHERE sessionId=? AND memberId=?',
  )
    .bind(id, me.id)
    .all<{ itemId: string; selected: number; note: string }>()
  const currentIds = new Set(items.map((item) => item.id))
  for (const r of result.results)
    if (currentIds.has(r.itemId)) reviews[r.itemId] = { selected: !!r.selected, note: r.note }
  const transcript = row.status === 'ready' ? await files.get(base + 'transcript.json') : null
  if (row.status === 'ready' && !transcript) throw missing()
  const cues: Cue[] = transcript ? JSON.parse(await transcript.text()) : []
  let narrative: unknown
  if (Array.isArray(saved)) {
    // Legacy arrays retain their exact item IDs and may have a separate narrative.
    const sidecar = await files.get(base + 'narrative.json')
    if (sidecar) {
      const raw = await sidecar.text()
      try {
        narrative = JSON.parse(raw)
      } catch {
        // The optional manual file may be incomplete while being edited.
      }
    }
  } else narrative = saved?.summary
  return json({
    ...describe(row),
    canDelete,
    items,
    reviews,
    cues,
    summary: narrative ? checkedNarrative(narrative, new Set(cues.map((cue) => cue.id))) : undefined,
  } satisfies SessionDetail)
}
