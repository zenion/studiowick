import type { SessionFiles } from './design-sessions.ts'

// Generation writes a candidate alongside immutable earlier results. Only
// an explicit selection changes the reader, download and search projection.
export type SummaryFile = 'topics.json' | 'generated.json' | 'summary.json'

export async function selectedSummary(files: SessionFiles, base: string): Promise<SummaryFile> {
  if (await files.head(base + 'topics-approved.json')) return 'topics.json'
  if (await files.head(base + 'generated-approved.json')) return 'generated.json'
  return 'summary.json'
}
