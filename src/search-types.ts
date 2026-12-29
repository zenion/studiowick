// Shared by the HTTP reader and MCP. URLs are Studio hash routes until MCP resolves them.
export type SearchSource = 'documents' | 'tasks' | 'sessions'
export type SearchKind = 'document' | 'comment' | 'task' | 'session' | 'summary' | 'review' | 'transcript' | 'note'
export type SearchMeta = {
  recordedAt?: string
  speaker?: string
  startMs?: number
  cueId?: string
  itemId?: string
  aliases?: string[]
  status?: string
  section?: string
  area?: string
  archived?: boolean
}
export type SearchEntry = {
  kind: SearchKind
  id: string
  title: string
  heading?: string
  body: string
  keywords?: string
  meta?: SearchMeta
}
export type SearchResult = Omit<SearchMeta, 'aliases'> & {
  source: SearchSource
  kind: SearchKind
  id: string
  title: string
  heading?: string
  snippet: string
  url: string
}
export type SearchPage = {
  results: SearchResult[]
  nextOffset: number | null
  warnings?: string[]
  revision?: string
}
