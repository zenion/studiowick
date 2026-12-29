// Only preserve session fragments through GitHub sign-in. Never accept
// a hostname, arbitrary path, or extra query data as a redirect destination.
export function isSessionLink(path: string) {
  return /^\/#\/sessions\/[a-z0-9][a-z0-9-]{0,63}(?:\?cue=s\d{1,2}p\d{1,3}c\d{1,6})?$/.test(path)
}

export type SessionListing = {
  id: string
  title: string
  recordedAt: string
  durationMs: number
  speakers: string[]
  participants?: { name: string; discordName: string; githubLogin?: string }[]
  status:
    'prepared' | 'processing' | 'summarizing' | 'summary_failed' | 'transcribed' | 'no_speech' | 'ready' | 'failed'
  deleting?: true
  completed: number
  total: number
}
export type Cue = { id: string; speaker: string; startMs: number; endMs: number; text: string }
export type SummaryItem = {
  id: string
  area: string
  kind: string
  title: string
  detail: string
  cueIds: string[]
}
export type Review = { selected: boolean; note: string }
export type SessionSummary = {
  origin: 'generated' | 'manual'
  overview: string
  sections: { category?: string; title: string; takeaway?: string; body: string; cueIds: string[] }[]
}
export type SessionDetail = SessionListing & {
  canDelete?: true
  cues: Cue[]
  summary?: SessionSummary
  items: SummaryItem[]
  reviews: Record<string, Review>
}
