import { z } from 'zod'
import type { Env } from './shared.ts'
import { registerSession, type SessionRow, type SummaryStatus } from './design-sessions.ts'
import { isDeleted, purgeFiles } from './session-cleanup.ts'
import { selectedSummary } from './session-version.ts'
import { indexDocuments, indexSessions, indexTasks } from './search-index.ts'
import {
  manifestSchema,
  identify,
  sessionId,
  mergeTranscript,
  model,
  options,
  parts,
  prefix,
  summaryModel,
  parseSummary,
  requestSummary,
  timedSegments,
  webVtt,
  type Segments,
  type SummaryResponse,
  type Manifest,
} from './session-core.ts'

const jobSchema = z.object({
  id: sessionId,
  step: z.enum(['start', 'transcribe', 'assemble', 'summarize', 'regenerate', 'topics', 'cleanup', 'index']),
  key: z.string().optional(),
})
export type SessionJob = z.infer<typeof jobSchema>
type Pipeline = Env & Required<Pick<Env, 'SESSION_BUCKET' | 'SESSION_QUEUE' | 'AI'>>
const jsonType = { contentType: 'application/json' }
const createOnly = { etagDoesNotMatch: '*' }
// A retained key on a previous deployment must not opt future calls into processing.
const summaryKey = (env: Env) => (env.SESSION_SUMMARIES === '1' ? env.OPENAI_API_KEY : undefined)

// A delete can race any R2 write, including one whose acknowledgement fails.
// Recheck after the work settles. A deletion supersedes the old job's error,
// but a failed purge must still retry via Queues.
async function whilePresent(env: Pipeline, id: string, work: () => Promise<unknown>) {
  if (!(await isDeleted(env.DB, id))) {
    let failure: unknown
    try {
      await work()
    } catch (error) {
      failure = error ?? Error('Session operation failed.')
    }
    if (!(await isDeleted(env.DB, id))) {
      if (failure !== undefined) throw failure
      return
    }
  }
  await purgeFiles(env.SESSION_BUCKET, id)
}

// R2 can send early, duplicate or out-of-order notifications. Cache immutable raw
// responses first. Only the final manifest can identify speakers or publish a session.
async function infer(env: Pipeline, id: string, key: string, durationMs?: number) {
  const base = prefix(id)
  const raw = base + 'whisper/' + key.slice(7, -5) + '.json'
  const cached = await env.SESSION_BUCKET.get(raw)
  if (cached) return timedSegments(await cached.json(), durationMs)
  const object = await env.SESSION_BUCKET.get(base + key)
  if (!object || !object.size || object.size > 10 * 1024 * 1024) throw Error('Missing or oversized audio part.')
  if (await isDeleted(env.DB, id)) return
  const result = await env.AI.run(model, { ...options, audio: { body: object.body, contentType: 'audio/flac' } })
  if (await isDeleted(env.DB, id)) return
  const segments = timedSegments(result, durationMs)
  const saved = await env.SESSION_BUCKET.put(raw, JSON.stringify(result), {
    onlyIf: createOnly,
    httpMetadata: jsonType,
  })
  if (!saved) return timedSegments(await (await env.SESSION_BUCKET.get(raw))!.json(), durationMs)
  return segments
}

const phases = [
  'processing',
  'failed',
  'transcript_only',
  'transcribed',
  'summary_failed',
  'no_speech',
  'ready',
] as const
type Phase = (typeof phases)[number]
type Notify = (id: string, phase: Phase) => void
type Progress = { phase: Phase; busyUntil: number }

// Recorder updates edit one message. A late response must not overwrite a newer
// phase. Coalesce simultaneous advances and leave one sender to drain them in
// order. A crashed sender's lease expires. No session artifacts are modified.
async function postProgress(env: Pipeline, recorder: NonNullable<Env['RECORDER']>, id: string, phase: Phase) {
  const bucket = env.SESSION_BUCKET
  const key = 'recorder-progress/' + id + '.json'
  const write = async (prior: R2Object | null, state: Progress) => {
    const attempt = () =>
      bucket.put(key, JSON.stringify(state), {
        onlyIf: prior ? { etagMatches: prior.etag } : new Headers({ 'If-None-Match': '*' }),
        httpMetadata: jsonType,
      })
    try {
      return await attempt()
    } catch {
      // R2 may throttle rapid writes to a single key. Retry the conditional
      // state change in the background, never the Discord request.
      await new Promise((resolve) => setTimeout(resolve, 1100))
      return attempt()
    }
  }
  let busyUntil: number
  let conflicts = 0
  for (;;) {
    const prior = await bucket.get(key)
    const old = await prior?.json<Progress>()
    if (old && phases.indexOf(old.phase) >= phases.indexOf(phase)) return
    const busy = old && old.busyUntil > Date.now()
    busyUntil = busy ? old.busyUntil : Date.now() + 60_000
    if (!(await write(prior, { phase, busyUntil }))) {
      if (++conflicts > phases.length || (await isDeleted(env.DB, id))) return
      continue
    }
    if (busy) return
    break
  }
  for (;;) {
    if (await isDeleted(env.DB, id)) return
    try {
      await recorder.fetch('https://recorder/progress', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, phase }),
        signal: AbortSignal.timeout(9000),
      })
    } catch {
      // Best effort. Continue draining newer updates even if delivery failed.
    }
    for (;;) {
      const latest = await bucket.get(key)
      const state = await latest?.json<Progress>()
      if (!state || state.busyUntil !== busyUntil) return
      if (state.phase !== phase) {
        phase = state.phase
        break
      }
      if (await write(latest, { phase, busyUntil: 0 })) return
      if (++conflicts > phases.length || (await isDeleted(env.DB, id))) return
    }
  }
}

class SummaryDispatchError extends Error {}

// Publish transcript access and the initial summary phase in one transaction.
// Delayed deliveries cannot reopen a finished review or erase a terminal failure.
async function setSummaryStatus(
  env: Pipeline,
  id: string,
  status: SummaryStatus,
  notify: Notify,
  mode: 'publish' | 'update' | 'retry' = 'update',
) {
  const phase = env.DB.prepare(
    `
    INSERT INTO design_session_summaries(sessionId,status)
    SELECT id,? FROM design_sessions WHERE id=? AND status='ready'
      AND NOT EXISTS (SELECT 1 FROM design_session_deletions WHERE id=?)
    ON CONFLICT(sessionId) DO UPDATE SET status=excluded.status
    WHERE excluded.status='ready' OR design_session_summaries.status IN ('summarizing','transcribed')
      OR (design_session_summaries.status='summary_failed' AND ?=1)
  `,
  ).bind(status, id, id, mode === 'retry' ? 1 : 0)
  const result =
    mode === 'publish'
      ? (
          await env.DB.batch([
            env.DB.prepare("UPDATE design_sessions SET status='ready', completed=total WHERE id=?").bind(id),
            phase,
          ])
        )[1]
      : await phase.run()
  if (!result.meta.changes) return
  if (status === 'summarizing' && mode === 'publish') {
    try {
      await env.SESSION_QUEUE.send({ id, step: 'summarize' })
    } catch {
      throw new SummaryDispatchError()
    }
  }
  notify(id, status === 'summarizing' ? 'transcribed' : status === 'transcribed' ? 'transcript_only' : status)
}

async function transcriptReady(env: Pipeline, id: string, notify: Notify, cueCount?: number) {
  const base = prefix(id)
  if (await env.SESSION_BUCKET.head(base + 'summary.json'))
    return setSummaryStatus(env, id, 'ready', notify, 'publish')
  // New assemblies know the exact count. On redelivery the canonical empty
  // transcript is the two-byte JSON array [].
  const silent =
    cueCount === undefined ? (await env.SESSION_BUCKET.head(base + 'transcript.json'))?.size === 2 : cueCount === 0
  const status = silent ? 'no_speech' : summaryKey(env) ? 'summarizing' : 'transcribed'
  await setSummaryStatus(env, id, status, notify, 'publish')
}

async function start(env: Pipeline, id: string, notify: Notify) {
  const base = prefix(id)
  const doc = await env.SESSION_BUCKET.get(base + 'manifest.json')
  if (!doc || doc.size > 600000) throw Error('Missing or oversized session manifest.')
  const m = identify(manifestSchema.parse(await doc.json()), JSON.parse(env.SESSION_IDENTITIES ?? '{}'))
  if (id !== m.id || !(await env.SESSION_BUCKET.head(base + 'audio.m4a')))
    throw Error('Invalid session or missing mix.')
  const row = await registerSession(env.DB, m)
  if (row.status === 'ready') return transcriptReady(env, id, notify)
  // A locally completed review is published with all three outputs in place
  // before its manifest. Keep its exact cue IDs and avoid paid inference.
  if (!row.completed && (await env.SESSION_BUCKET.head(base + 'summary.json'))) {
    if (
      !(await env.SESSION_BUCKET.head(base + 'transcript.json')) ||
      !(await env.SESSION_BUCKET.head(base + 'transcript.vtt'))
    )
      throw Error('A published review is missing its transcript.')
    return setSummaryStatus(env, id, 'ready', notify, 'publish')
  }
  notify(id, 'processing')
  const seen = await env.DB.prepare('SELECT part FROM design_parts WHERE sessionId=?')
    .bind(id)
    .all<{ part: string }>()
  if (row.status === 'failed')
    await env.DB.prepare("UPDATE design_sessions SET status='processing' WHERE id=? AND status='failed'")
      .bind(id)
      .run()
  const completed = new Set(seen.results.map((r) => r.part))
  const pending = parts(m).filter((p) => !completed.has(p.key))
  if (await isDeleted(env.DB, id)) return
  if (!pending.length) return env.SESSION_QUEUE.send({ id, step: 'assemble' })
  for (let i = 0; i < pending.length; i += 100) {
    await env.SESSION_QUEUE.sendBatch(
      pending.slice(i, i + 100).map(({ key }) => ({ body: { id, key, step: 'transcribe' as const } })),
    )
  }
}

const itemNamespace = { summary: 'item', generated: 'generated', topics: 'topic' } as const

// The claim is permanent, including after an ambiguous timeout. Both automatic
// summaries and explicit comparisons can replay output without new inference.
async function generate(
  env: Pipeline,
  id: string,
  notify: Notify,
  output: keyof typeof itemNamespace,
  retryBeforeSend = false,
) {
  const apiKey = summaryKey(env)
  if (!apiKey) return
  const base = prefix(id)
  const bucket = env.SESSION_BUCKET
  if (await bucket.head(base + output + '.json')) return true
  // Explicit operator recovery only after confirming the first request never
  // left the Worker. A normal redelivery can never initiate another attempt.
  const attempt = output === 'topics' ? 'topics' : retryBeforeSend ? 'generated-retry' : 'generated'
  if (attempt === 'generated-retry') {
    const first = await bucket.get(base + 'generated-response.json')
    if (!first || (await first.json<SummaryResponse>()).status !== 'transport_error') return
  }
  if (output === 'generated') {
    const original = await bucket.get(base + 'summary.json')
    if (!original || !Array.isArray(await original.json())) return
  }
  if (output === 'topics') {
    // Stage a candidate only for a finished review. Older imported reviews
    // may lack a phase row. An existing approval must never select new bytes.
    const phase = await env.DB.prepare('SELECT status FROM design_session_summaries WHERE sessionId=?')
      .bind(id)
      .first<string>('status')
    if (phase !== null && phase !== 'ready') return
    const prior = await selectedSummary(bucket, base)
    if (prior === 'topics.json' || !(await bucket.head(base + prior))) return
  }
  const transcript = await bucket.get(base + 'transcript.json')
  if (!transcript) throw Error('Missing transcript.')
  const cues = z
    .array(
      z.object({
        id: z.string().min(1),
        speaker: z.string(),
        text: z.string(),
        startMs: z.number(),
        endMs: z.number(),
      }),
    )
    .parse(await transcript.json())
  if (!cues.length) return 'no_speech'
  if (new Set(cues.map((c) => c.id)).size !== cues.length) throw Error('Duplicate transcript cue.')
  if (output === 'summary')
    await setSummaryStatus(env, id, 'summarizing', notify, retryBeforeSend ? 'retry' : 'update')
  function save(key: string, data: unknown) {
    return bucket.put(base + (key ? attempt : output) + key + '.json', JSON.stringify(data), {
      onlyIf: new Headers({ 'If-None-Match': '*' }),
      httpMetadata: jsonType,
    })
  }
  const cached = await bucket.get(base + attempt + '-response.json')
  let response: SummaryResponse
  if (cached) response = await cached.json<SummaryResponse>()
  else {
    const claim = await save('-claim', { model: summaryModel, startedAt: new Date().toISOString() })
    if (!claim) return 'claimed'
    // A failed pre-send check must never submit the transcript. Record that
    // outcome for the existing explicit pre-send recovery path.
    const deleted = await isDeleted(env.DB, id).catch(() => undefined)
    if (deleted) return
    response =
      deleted === undefined
        ? { model: summaryModel, status: 'transport_error', usage: null, text: '' }
        : await requestSummary(cues, apiKey)
    // Preserve an already-paid result across transient D1 failures. The outer
    // guard must confirm deletion status again before it can acknowledge.
    if (await isDeleted(env.DB, id).catch(() => false)) return
    // Retry only the storage operation in case of a transient R2 failure.
    try {
      await save('-response', response)
    } catch {
      await save('-response', response)
    }
  }
  let review
  try {
    review = parseSummary(cues, response, itemNamespace[output])
    if (output === 'generated' && !review.items.length) throw Error('Empty review.')
  } catch {
    await save('-error', {
      error: response.status === 'completed' ? 'invalid_review' : response.status,
      httpStatus: response.httpStatus,
    })
    if (output === 'summary') throw Error('Summary unavailable.')
    return
  }
  await save('', review)
  return true
}

async function processJob(env: Pipeline, { id, step, key }: SessionJob, notify: Notify, attempts: number) {
  if (step === 'cleanup') return
  if (step === 'index') {
    // Explicit, replayable backfill. Never dispatch transcription, summaries or a DM.
    if (key === 'workspace') {
      await indexDocuments(env)
      await indexTasks(env)
    }
    return indexSessions(env, id, true)
  }
  if (step === 'start') return start(env, id, notify)
  const base = prefix(id)
  const row = await env.DB.prepare('SELECT * FROM design_sessions WHERE id=?').bind(id).first<SessionRow>()
  if (!row) throw Error('Unknown session.')
  const m: Manifest = JSON.parse(row.manifest)
  const bucket = env.SESSION_BUCKET
  if (step === 'topics') {
    if (row.status === 'ready' && key === undefined) await generate(env, id, notify, 'topics')
    return
  }
  if (step === 'regenerate') {
    if (row.status === 'ready') await generate(env, id, notify, 'generated', key === 'retry-before-send')
    return
  }
  if (step === 'summarize') {
    if (row.status !== 'ready') return
    if (!summaryKey(env)) return transcriptReady(env, id, notify)
    const retry = key === 'retry-before-send'
    const result = await generate(env, id, notify, 'summary', retry)
    // A duplicate first delivery can race the active request. If that request
    // crashed after claiming, redelivery must exhaust without another charge.
    if (result === 'claimed') {
      if (attempts > 1) throw Error('Waiting for the prior summary response.')
      return
    }
    if (result) await setSummaryStatus(env, id, result === 'no_speech' ? result : 'ready', notify)
    return
  }
  if (row.status === 'ready') {
    if (step === 'assemble') return transcriptReady(env, id, notify)
    return
  }
  if (step === 'transcribe') {
    const part = parts(m).find((p) => p.key === key)
    if (!key || !part) throw Error('Unknown session part.')
    const segments = await infer(env, id, key, part.durationMs)
    if (!segments) return
    // Count unique committed keys in the same transaction as this insert. Replaying
    // the last delivery also repairs an interrupted hand-off to the assembly job.
    const [, progress] = await env.DB.batch<{ completed: number }>([
      env.DB.prepare(
        'INSERT OR IGNORE INTO design_parts(sessionId,part,segments) SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM design_session_deletions WHERE id=?)',
      ).bind(id, key, JSON.stringify(segments), id),
      env.DB.prepare(
        'UPDATE design_sessions SET completed=(SELECT COUNT(*) FROM design_parts WHERE sessionId=?) WHERE id=? AND status!=? RETURNING completed',
      ).bind(id, id, 'ready'),
    ])
    if (progress.results[0]?.completed === row.total) await env.SESSION_QUEUE.send({ id, step: 'assemble' })
    return
  }
  const rows = await env.DB.prepare('SELECT part,segments FROM design_parts WHERE sessionId=?')
    .bind(id)
    .all<{ part: string; segments: string }>()
  const cues = mergeTranscript(m, new Map(rows.results.map((r) => [r.part, JSON.parse(r.segments) as Segments])))
  await bucket.put(base + 'transcript.json', JSON.stringify(cues), { httpMetadata: jsonType })
  await bucket.put(base + 'transcript.vtt', webVtt(cues), {
    httpMetadata: { contentType: 'text/vtt; charset=utf-8' },
  })
  await transcriptReady(env, id, notify, cues.length)
}

const notification = z.object({
  action: z.enum(['PutObject', 'CopyObject', 'CompleteMultipartUpload']),
  object: z.object({ key: z.string() }),
})
export async function sessionQueue(
  batch: MessageBatch<unknown>,
  env: Env,
  ctx?: Pick<ExecutionContext, 'waitUntil'>,
) {
  if (!env.AI || !env.SESSION_BUCKET || !env.SESSION_QUEUE) throw Error('Session bindings are missing.')
  const pipeline = env as Pipeline
  const notify: Notify = (id, phase) => {
    // Search is derived data. Failure must never retry a paid transcript or
    // summary. A future search also repairs any missing or stale projection.
    if (ctx && phase !== 'failed' && phase !== 'processing') {
      ctx.waitUntil(
        indexSessions(pipeline, id).catch(() => {
          console.warn(JSON.stringify({ event: 'search_refresh_failed', source: 'sessions' }))
        }),
      )
    }
    if (
      !env.RECORDER ||
      env.LOCAL_DOCS ||
      env.LOCAL_SESSIONS ||
      !/^discord-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
    )
      return
    // Progress outlives the job. If cleanup fails after its final write, queue
    // only the marker check and purge. Never replay a paid job or a DM.
    const recorder = env.RECORDER
    const send = whilePresent(pipeline, id, () =>
      postProgress(pipeline, recorder, id, phase).catch(() => {}),
    ).catch(() => pipeline.SESSION_QUEUE.send({ id, step: 'cleanup' }))
    ctx?.waitUntil(send)
  }
  for (const msg of batch.messages) {
    let job: SessionJob | undefined
    try {
      const event = notification.safeParse(msg.body)
      if (event.success) {
        const match = /^design-sessions\/([a-z0-9][a-z0-9-]{0,63})\/(.+)$/.exec(event.data.object.key)
        if (match?.[2] === 'manifest.json') job = { id: match[1], step: 'start' }
        else if (match && /^chunks\/\d{1,2}\/\d{1,3}\.flac$/.test(match[2]))
          await whilePresent(pipeline, match[1], () => infer(pipeline, match[1], match[2]))
        else if (match && (await isDeleted(env.DB, match[1]))) await purgeFiles(pipeline.SESSION_BUCKET, match[1])
      } else job = jobSchema.parse(msg.body)
      if (job) await whilePresent(pipeline, job.id, () => processJob(pipeline, job!, notify, msg.attempts))
      msg.ack()
    } catch (error) {
      if (
        msg.attempts >= 4 &&
        job &&
        job.step !== 'regenerate' &&
        job.step !== 'topics' &&
        job.step !== 'index' &&
        job.step !== 'cleanup' &&
        !(await isDeleted(env.DB, job.id))
      ) {
        if (job.step === 'summarize' || error instanceof SummaryDispatchError)
          await setSummaryStatus(pipeline, job.id, 'summary_failed', notify)
        else {
          const failed = await env.DB.prepare(
            "UPDATE design_sessions SET status='failed' WHERE id=? AND status!='ready'",
          )
            .bind(job.id)
            .run()
          if (failed.meta.changes || job.step === 'start') notify(job.id, 'failed')
        }
      }
      console.error(
        JSON.stringify({ event: 'session_job_failed', step: job?.step ?? 'upload', attempt: msg.attempts }),
      )
      msg.retry({ delaySeconds: Math.min(300, 10 * 2 ** msg.attempts) })
    }
  }
}
