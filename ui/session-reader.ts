import type { Cue, SessionDetail, SessionListing, SessionSummary } from '../src/session-types.ts'
import type { SearchResult } from '../src/search-types.ts'

// Keep each recording's status and owner controls together. Search can find
// older sessions outside the latest archive listing and return multiple cues.
export function groupSessions(
  sessions: SessionListing[],
  hits: SearchResult[],
  matches: (session: SessionListing) => boolean,
) {
  const byId = new Map(sessions.map((s) => [s.id, s]))
  const groups = new Map<string, SearchResult[]>()
  for (const hit of hits) {
    const session = byId.get(hit.id)
    if (session?.deleting) continue
    const entries = groups.get(hit.id) ?? []
    if (!session || hit.kind !== 'session') entries.push(hit)
    groups.set(hit.id, entries)
  }
  for (const session of sessions) {
    if (!groups.has(session.id) && matches(session)) groups.set(session.id, [])
  }
  return Array.from(groups, ([id, entries]) => ({ id, session: byId.get(id), entries }))
}

export function time(ms: number) {
  const seconds = Math.floor(ms / 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    (seconds >= 3600 ? Math.floor(seconds / 3600) + ':' : '') +
    pad(Math.floor(seconds / 60) % 60) +
    ':' +
    pad(seconds % 60)
  )
}

// Transcript availability and summary completion are independent. Both the
// archive and the reader use this table to decide when to keep polling.
export const sessionStates = {
  prepared: { label: 'Audio only', transcript: false, pending: false },
  processing: { label: 'Transcribing', transcript: false, pending: true },
  failed: { label: 'Transcription failed', transcript: false, pending: false },
  summarizing: { label: 'Summarizing', transcript: true, pending: true },
  transcribed: { label: 'Transcript only', transcript: true, pending: false },
  summary_failed: { label: 'Summary failed', transcript: true, pending: false },
  no_speech: { label: 'No speech', transcript: true, pending: false },
  ready: { label: 'Ready', transcript: true, pending: false },
} satisfies Record<SessionListing['status'], { label: string; transcript: boolean; pending: boolean }>

export type View = 'Summary' | 'For review' | 'Transcript'

// Until the reader interacts, show the best available view on every refresh.
export function readerView(session: Pick<SessionDetail, 'summary' | 'items'>, selected?: View): View {
  if (selected === 'Transcript') return selected
  if (selected === 'For review' && (session.items.length || session.summary)) return selected
  return session.summary ? 'Summary' : session.items.length ? 'For review' : 'Transcript'
}

export function sources(ids: string[], byId: Map<string, Cue>) {
  return [...new Set(ids)]
    .map((id) => byId.get(id))
    .filter((cue): cue is Cue => !!cue)
    .sort((a, b) => a.startMs - b.startMs)
}

// A paragraph may cite many consecutive cues. Keep the opening and the
// biggest jumps in time, so revisited topics remain discoverable at a glance.
export function sourcePreview(links: Cue[], active?: Cue) {
  if (links.length <= 6) return links
  const keep = new Set([links[0]])
  if (active && links.includes(active)) keep.add(active)
  const gaps = links.slice(1).map((cue, i) => ({ cue, gap: cue.startMs - links[i].endMs }))
  for (const { cue } of gaps.sort((a, b) => b.gap - a.gap)) {
    keep.add(cue)
    if (keep.size === 4) break
  }
  return links.filter((cue) => keep.has(cue))
}

// Show complete nearby utterances, without reaching across a long silence.
export function excerpt(cues: Cue[], cue: Cue) {
  const index = cues.indexOf(cue)
  if (index < 0) return []
  let first = index,
    last = index
  while (first > 0 && index - first < 2 && cue.startMs - cues[first - 1].endMs <= 12000) first--
  while (last + 1 < cues.length && last - index < 2 && cues[last + 1].startMs - cue.endMs <= 12000) last++
  return cues.slice(first, last + 1)
}

// A topic may draw on several parts of the conversation. Keep the summary's
// emphasis within each area, independent of the timestamps on its citations.
export function topicGroups(summary: SessionSummary) {
  const groups = new Map<string, number[]>()
  summary.sections.forEach((section, index) => {
    const category = section.category?.trim() ?? ''
    const topics = groups.get(category) ?? []
    topics.push(index)
    groups.set(category, topics)
  })
  return Array.from(groups, ([category, topics]) => ({ category, topics }))
}

export function fullText(summary: SessionSummary) {
  const paragraphs = [summary.overview]
  for (const { category, topics } of topicGroups(summary)) {
    if (category) paragraphs.push(category)
    for (const index of topics) {
      const { title, takeaway, body } = summary.sections[index]
      paragraphs.push(title)
      if (takeaway) paragraphs.push(takeaway)
      paragraphs.push(body)
    }
  }
  return paragraphs.join('\n\n')
}
