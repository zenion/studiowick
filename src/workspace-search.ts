import { z } from 'zod'
import { sessionAccess } from './design-sessions.ts'
import { indexDocuments, indexSessions, indexTasks } from './search-index.ts'
import { sessionId } from './session-core.ts'
import type { SearchSource, SearchKind, SearchMeta, SearchPage, SearchResult } from './search-types.ts'
import { type Env, type Member, HttpError } from './shared.ts'

const sources = ['documents', 'tasks', 'sessions'] as const
export const searchSchema = z.strictObject({
  query: z.string().trim().min(1).max(180).describe('All words, in any order. Double quotes match a phrase.'),
  sources: z.array(z.enum(sources)).min(1).max(3).optional(),
  speaker: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .optional()
    .describe('Limit to transcript cues by this display name, Discord or GitHub handle.'),
  sessionId: sessionId.optional().describe('Search within one design session.'),
  includeArchived: z
    .boolean()
    .optional()
    .describe('Include archived tasks. Historical documents are always labeled.'),
  limit: z.int().min(1).max(30).optional(),
  offset: z.int().min(0).max(1_000_000).optional(),
})

// Build the entire MATCH grammar here. User input contributes literal tokens
// only. Quotes mean adjacency, while bare words support incremental typing.
function pattern(text: string) {
  const clauses = new Set<string>()
  for (const part of text.normalize('NFC').matchAll(/"([^"]*)"|([^"\s]+)/gu)) {
    const words = (part[1] ?? part[2]).match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? []
    if (!words.length) continue
    if (part[1] !== undefined) clauses.add('"' + words.join(' ') + '"')
    else for (const word of words) clauses.add('"' + word + '"*')
  }
  if (!clauses.size) throw new HttpError(400, 'Enter a word or phrase to search for.')
  if (clauses.size > 24) throw new HttpError(400, 'Use at most 24 search terms.')
  return '{title heading body keywords} : (' + [...clauses].join(' AND ') + ')'
}

type Hit = { kind: SearchKind; itemId: string; title: string; heading: string; snippet: string; meta: string }
function hit(row: Hit): SearchResult {
  const { aliases, section, displayTitle, ...meta } = JSON.parse(row.meta) as SearchMeta & {
    displayTitle?: string
  }
  const { kind, itemId: id } = row
  const source = kind === 'document' || kind === 'comment' ? 'documents' : kind === 'task' ? 'tasks' : 'sessions'
  const url =
    source === 'documents'
      ? '#/docs/' +
        id.split('/').map(encodeURIComponent).join('/') +
        (section ? '?section=' + encodeURIComponent(section) : '')
      : source === 'tasks'
        ? '#/tasks/' + id
        : '#/sessions/' + id + (meta.cueId ? '?cue=' + encodeURIComponent(meta.cueId) : '')
  const snippet = row.snippet.replace(/\s+/g, ' ').trim()
  const clip = (s: string) => (s.length > 360 ? s.slice(0, 359).replace(/[\uD800-\uDBFF]$/, '') + '…' : s)
  return {
    source,
    kind,
    id,
    title: clip(displayTitle ?? row.title),
    heading: row.heading && row.heading !== row.itemId ? clip(row.heading) : undefined,
    snippet: clip(snippet),
    url,
    ...meta,
    ...(section ? { section: clip(section) } : {}),
  }
}

export async function searchWorkspace(
  env: Env,
  member: Member,
  input: z.infer<typeof searchSchema>,
  sessions: boolean | { includeTranscript?: boolean; includeNotes?: boolean },
): Promise<SearchPage> {
  const { query, sessionId: id, speaker, limit = 20, offset = 0 } = input
  const expression = pattern(query)
  const requested = new Set<SearchSource>(input.sources ?? sources)
  if (id || speaker) {
    if (!requested.has('sessions'))
      throw new HttpError(400, 'Choose design sessions to filter by recording or speaker.')
    requested.clear()
    requested.add('sessions')
  }
  if (!sessions || !sessionAccess(env, member)) requested.delete('sessions')
  if (!requested.size) throw new HttpError(403, 'Design session search is unavailable.')
  let revision: string | undefined
  const warnings: string[] = []
  const skipped: string[] = []
  const available: SearchSource[] = []
  // A provider failure excludes that whole source. Never serve a stale cached
  // document after a failed refresh or recover deleted content from an index.
  const providers = {
    documents: async () => {
      revision = await indexDocuments(env)
    },
    tasks: () => indexTasks(env),
    sessions: () => indexSessions(env, id, false, (session) => skipped.push(session)),
  } satisfies Record<SearchSource, () => Promise<void>>
  await Promise.all(
    [...requested].map(async (source) => {
      try {
        await providers[source]()
        available.push(source)
      } catch {
        warnings.push('Search is temporarily unavailable for ' + source + '.')
        console.warn(JSON.stringify({ event: 'search_refresh_failed', source }))
      }
    }),
  )
  if (!available.length) throw new HttpError(503, warnings.join(' '))
  const match = expression + ' AND bucket : (' + available.map((s) => '"' + s + '"').join(' OR ') + ')'
  const conditions = [
    'studio_passages MATCH ?',
    "(p.memberId='' OR (p.memberId=? AND EXISTS (SELECT 1 FROM design_reviews r WHERE r.sessionId=p.itemId AND r.memberId=p.memberId AND r.itemId=json_extract(p.meta,'$.itemId') AND r.note=p.body)))",
    "(p.kind IN ('document','comment','task') OR EXISTS (SELECT 1 FROM design_sessions s WHERE s.id=p.itemId AND NOT EXISTS (SELECT 1 FROM design_session_deletions d WHERE d.id=s.id)))",
  ]
  const params: (string | number)[] = [match, member.id]
  // The web reader can search every kind. For a scoped reader, allow only
  // requested kinds before ranking and pagination, including on a warm index.
  if (typeof sessions === 'object' && available.includes('sessions')) {
    const kinds: SearchKind[] = ['document', 'comment', 'task', 'session', 'summary', 'review']
    if (sessions.includeTranscript) kinds.push('transcript')
    if (sessions.includeNotes) kinds.push('note')
    conditions.push('p.kind IN (SELECT value FROM json_each(?))')
    params.push(JSON.stringify(kinds))
  }
  if (skipped.length) {
    // Exclude an obsolete projection, including its notes, without hiding
    // results from the rest of the archive or disclosing the affected IDs.
    conditions.push('p.itemId NOT IN (SELECT value FROM json_each(?))')
    params.push(JSON.stringify(skipped))
    warnings.push('Some recordings could not be searched. Try again shortly.')
    console.warn(JSON.stringify({ event: 'search_refresh_failed', source: 'sessions' }))
  }
  if (!input.includeArchived) conditions.push("(p.kind<>'task' OR NOT json_extract(p.meta,'$.archived'))")
  if (id) {
    conditions.push('p.itemId=?')
    params.push(id)
  }
  if (speaker) {
    conditions.push(
      "p.kind='transcript' AND EXISTS (SELECT 1 FROM json_each(p.meta,'$.aliases') WHERE value=? COLLATE NOCASE)",
    )
    params.push(speaker.replace(/^@/, ''))
  }
  if (/^sw-\d+$/i.test(query)) {
    conditions.push("(p.kind<>'task' OR p.itemId=?)")
    params.push(query.toUpperCase())
  }
  const data = await env.DB.prepare(
    `
    SELECT p.kind,p.itemId,p.title,p.heading,p.meta,snippet(studio_passages,2,'','',' … ',32) AS snippet
    FROM studio_passages p WHERE ${conditions.join(' AND ')}
    ORDER BY CASE WHEN p.itemId=? COLLATE NOCASE OR p.title=? COLLATE NOCASE THEN 0 ELSE 1 END,
      bm25(studio_passages,6,4,1,1.3,0) *
        CASE WHEN p.itemId LIKE 'docs/archive/%' THEN 0.55
             WHEN p.kind IN ('summary','review','session') THEN 1.25 ELSE 1.0 END,
      p.itemId,p.rowid LIMIT ? OFFSET ?`,
  )
    .bind(...params, query, query, limit + 1, offset)
    .all<Hit>()
  return {
    results: data.results.slice(0, limit).map(hit),
    nextOffset: data.results.length > limit ? offset + limit : null,
    ...(warnings.length ? { warnings } : {}),
    ...(revision ? { revision } : {}),
  }
}
