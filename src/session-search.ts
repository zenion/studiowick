import { z } from 'zod'
import type { SessionFiles } from './design-sessions.ts'
import type { SearchEntry } from './search-types.ts'
import type { SummaryFile } from './session-version.ts'
import { checkedNarrative, listing, type Manifest, prefix } from './session-core.ts'

// Only the same user-facing fields as the reader enter the search index.
// Never serialize an entire manifest, provider response or review object.
const transcript = z.array(
  z.object({
    id: z.string().min(1),
    speaker: z.string(),
    startMs: z.int().nonnegative(),
    text: z.string(),
  }),
)
const recommendations = z.array(
  z.object({
    id: z.string(),
    area: z.string(),
    kind: z.string(),
    title: z.string(),
    detail: z.string(),
    cueIds: z.array(z.string()),
  }),
)
const review = z.object({ summary: z.unknown(), items: recommendations })
const day = new Intl.DateTimeFormat('en', { dateStyle: 'long', timeZone: 'UTC' })

export async function sessionRows(
  files: SessionFiles,
  manifest: Manifest,
  phase: 'audio' | 'transcript' | 'summary',
  file: SummaryFile = 'summary.json',
): Promise<SearchEntry[]> {
  const { id, title, recordedAt, participants = [] } = listing(manifest)
  const base = prefix(id)
  async function required(name: string): Promise<unknown> {
    const file = await files.get(base + name)
    if (!file) throw Error('Missing session search input.')
    return JSON.parse(await file.text())
  }

  const aliases = new Map(
    participants.map(({ name, discordName, githubLogin }) => [
      name,
      [...new Set([name, discordName, ...(githubLogin ? [githubLogin] : [])])],
    ]),
  )
  const names = [...aliases.values()].flat()
  const rows: SearchEntry[] = [
    {
      kind: 'session',
      id,
      title,
      body: day.format(new Date(recordedAt)) + ' · ' + [...aliases.keys()].join(', '),
      keywords: [id, recordedAt.slice(0, 10), ...names].join(' '),
      meta: { recordedAt, aliases: names },
    },
  ]
  if (phase === 'audio') return rows

  const cues = transcript.parse(await required('transcript.json'))
  const starts = new Map<string, number>()
  for (const { id: cueId, speaker, startMs, text } of cues) {
    const labels = aliases.get(speaker) ?? [speaker]
    starts.set(cueId, startMs)
    rows.push({
      kind: 'transcript',
      id,
      title,
      body: text,
      keywords: labels.join(' '),
      meta: { recordedAt, speaker, aliases: labels, startMs, cueId },
    })
  }
  if (phase === 'transcript') return rows

  // Match the reader's approval boundary. A failed read of an approved
  // replacement is retryable and must never revive the superseded review.
  const saved = await required(file)
  let narrative: unknown
  let items: z.infer<typeof recommendations>
  if (Array.isArray(saved)) {
    items = recommendations.parse(saved)
    const sidecar = await files.get(base + 'narrative.json')
    if (sidecar) {
      const raw = await sidecar.text()
      try {
        narrative = JSON.parse(raw)
      } catch {
        // A partial optional narrative does not invalidate the review items.
      }
    }
  } else {
    const value = review.parse(saved)
    narrative = value.summary
    items = value.items
  }

  // Citations are playback targets. Generated prose is not a speaker quote.
  function citation(ids: string[]) {
    const cueId = ids.find((key) => starts.has(key))
    return cueId ? { cueId, startMs: starts.get(cueId) } : {}
  }
  const summary = checkedNarrative(narrative, new Set(starts.keys()))
  if (summary) {
    rows.push({
      kind: 'summary',
      id,
      title,
      heading: 'Overview',
      body: summary.overview,
      keywords: summary.origin,
      meta: { recordedAt },
    })
    for (const section of summary.sections) {
      rows.push({
        kind: 'summary',
        id,
        title,
        heading: section.title,
        body: section.takeaway ? section.takeaway + '\n' + section.body : section.body,
        keywords: [summary.origin, section.category].filter(Boolean).join(' '),
        meta: { recordedAt, area: section.category, ...citation(section.cueIds) },
      })
    }
  }
  for (const item of items) {
    rows.push({
      kind: 'review',
      id,
      title,
      heading: item.title,
      body: item.detail,
      keywords: item.area + ' ' + item.kind,
      meta: { recordedAt, itemId: item.id, area: item.area, status: item.kind, ...citation(item.cueIds) },
    })
  }
  return rows
}
