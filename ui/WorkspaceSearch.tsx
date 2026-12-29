import { useEffect, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  AudioLines,
  BookOpen,
  ChevronRight,
  CornerDownLeft,
  FileText,
  ListChecks,
  ListTodo,
  MessageSquare,
  NotebookPen,
  Search,
  TextQuote,
  X,
} from 'lucide-react'
import type { SearchPage, SearchResult, SearchSource } from '../src/search-types.ts'
import { api, linkTo, Modal, titleOf, useStudio } from './context.tsx'
import { time } from './session-reader.ts'
import './workspace-search.css'

type Matches = {
  results: SearchResult[]
  loading?: boolean
  warnings?: string[]
  error?: string
  next?: () => void
}
type Scope = {
  source?: SearchSource
  speaker?: string
  includeArchived?: boolean
  revision?: string
}

// One lifetime per search, including retries and pagination. Never show a
// previous query's hits or allow Enter to open them during the debounce.
export function useSearch(query: string, { source, speaker, includeArchived, revision }: Scope): Matches {
  const key = JSON.stringify([query, source, speaker, includeArchived, revision])
  const [page, setPage] = useState<Matches & { key: string }>()
  useEffect(() => {
    if (!query) {
      setPage(undefined)
      return
    }
    const controller = new AbortController()
    let results: SearchResult[] = []
    async function load(offset: number) {
      if (controller.signal.aborted) return
      setPage({ key, results, loading: true })
      try {
        const body = { query, sources: source && [source], speaker, includeArchived, limit: 15, offset }
        const response = await api<SearchPage>('/api/search', 'POST', body, controller.signal)
        const { nextOffset, warnings } = response
        results = results.concat(response.results)
        setPage({ key, results, warnings, next: nextOffset === null ? undefined : () => load(nextOffset) })
      } catch (e) {
        if (controller.signal.aborted) return
        if (e instanceof Error && 'status' in e && [401, 403].includes(Number(e.status))) results = []
        const error = e instanceof Error ? e.message : 'Search unavailable.'
        setPage({ key, results, error, next: () => load(offset) })
      }
    }
    const timer = window.setTimeout(() => load(0), 200)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [key, query, source, speaker, includeArchived])
  return page?.key === key ? page : { loading: !!query, results: [] }
}

export function SearchMessages({ page, empty, onNext }: { page: Matches; empty: boolean; onNext?: () => void }) {
  return (
    <div className="ws-messages" role="status">
      {page.warnings?.map((warning) => (
        <p key={warning}>{warning}</p>
      ))}
      {page.loading && <p>{page.results.length ? 'Loading more…' : 'Searching…'}</p>}
      {page.error && <p>{page.error}</p>}
      {empty && !page.loading && !page.error && !page.warnings?.length && (
        <p>No matches. Try fewer words or a shorter phrase.</p>
      )}
      {page.next && (
        <button
          className="btn"
          onClick={() => {
            onNext?.()
            page.next?.()
          }}
        >
          {page.error ? 'Try again' : 'Show more results'}
        </button>
      )}
    </div>
  )
}

const kinds = {
  document: [FileText, 'Document'],
  comment: [MessageSquare, 'Discussion'],
  task: [ListChecks, 'Task'],
  session: [AudioLines, 'Recording'],
  summary: [BookOpen, 'Summary'],
  review: [ListTodo, 'For review'],
  transcript: [TextQuote, 'Transcript'],
  note: [NotebookPen, 'My note'],
} as const
const date = new Intl.DateTimeFormat('en', { dateStyle: 'medium' })
const fold = (word: string) => word.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')

// Only mark words in plain text. Neither search terms nor stored snippets
// become HTML or regex source.
function highlight(query: string) {
  const words = fold(query).match(/[\p{L}\p{N}]+/gu) ?? []
  return (text: string) =>
    text.split(/([\p{L}\p{N}\p{M}]+)/u).map((part, i) => {
      if (i % 2) {
        const token = fold(part)
        if (words.some((word) => token.startsWith(word))) return <mark key={i}>{part}</mark>
      }
      return part
    })
}

export function SearchMatch({
  result,
  query,
  passage,
}: {
  result: SearchResult
  query: string
  passage?: boolean
}) {
  const { source, kind, id, title, heading, startMs, speaker, status, snippet, archived, recordedAt } = result
  const [Icon, label] = kinds[kind]
  const mark = highlight(query)
  const metadata = [
    kind === 'task' || kind === 'comment' ? heading || id : label,
    archived || id.startsWith('docs/archive/') ? 'Archive' : undefined,
    result.area,
    status && (source !== 'sessions' || result.itemId) ? status.replaceAll('_', ' ') : undefined,
    !passage && recordedAt ? date.format(new Date(recordedAt)) : undefined,
    speaker,
  ].filter(Boolean)
  const subheading = kind !== 'task' && kind !== 'comment' && heading !== title && heading !== label && heading
  const headingText = [!passage && title, subheading].filter(Boolean).join(' · ')
  // FTS snippets from the beginning of a Markdown section may repeat its heading.
  const body = kind === 'document' ? snippet.replace(/^#{1,6}\s+/, '') : snippet
  const excerpt =
    kind === 'document' && heading && (body === heading || body.startsWith(heading + ' '))
      ? body.slice(heading.length).trimStart()
      : body
  return (
    <>
      <Icon size={17} aria-hidden />
      <div className="ws-hit">
        <div className="ws-meta">
          {startMs != null && <b>{time(startMs)}</b>}
          <span>{mark(metadata.join(' · '))}</span>
        </div>
        {headingText && <strong>{mark(headingText)}</strong>}
        {excerpt && <span>{mark(excerpt)}</span>}
      </div>
      <ChevronRight size={16} aria-hidden />
    </>
  )
}

const scopes = [
  [undefined, 'All'],
  ['documents', 'Documents'],
  ['tasks', 'Tasks'],
  ['sessions', 'Sessions'],
] as const

export function SearchDialog({ close, designSessions }: { close: () => void; designSessions: boolean }) {
  const { docs, tasks, docsMessage } = useStudio()
  const [term, setTerm] = useState('')
  const [source, setSource] = useState<SearchSource>()
  const [archived, setArchived] = useState(false)
  const [active, select] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const query = term.trim()
  const page = useSearch(query, { source, includeArchived: source === 'tasks' && archived })
  const quick = [
    ...(!source || source === 'documents'
      ? docs
          .filter((d) => source || !d.path.startsWith('docs/archive/'))
          .slice(0, source ? 10 : 3)
          .map((d) => ({ title: titleOf(d), url: linkTo(d.path), Icon: FileText }))
      : []),
    ...(designSessions && (!source || source === 'sessions')
      ? [{ title: 'Recordings', url: '#/sessions', Icon: AudioLines }]
      : []),
    ...(!source || source === 'tasks'
      ? tasks
          .filter((t) => !t.archived || (source === 'tasks' && archived))
          .slice(0, source ? 8 : 3)
          .map((t) => ({ title: t.id + ' · ' + t.title, url: '#/tasks/' + t.id, Icon: ListChecks }))
      : []),
  ]
  const rows = query ? page.results : quick
  const index = active < rows.length ? active : 0
  function reset() {
    select(0)
    if (list.current) list.current.scrollTop = 0
    input.current?.focus()
  }
  const placeholder =
    source === 'sessions'
      ? 'Search speakers, summaries and transcripts'
      : source === 'tasks'
        ? 'Search tasks and notes'
        : source === 'documents'
          ? 'Search documents and discussions'
          : designSessions
            ? 'Search documents, tasks and sessions'
            : 'Search documents and tasks'
  return (
    <Modal close={close} title="Search workspace">
      <div className="ws-dialog">
        <div className="ws-input">
          <Search size={20} />
          <input
            ref={input}
            role="combobox"
            autoFocus
            autoComplete="off"
            aria-label="Search workspace"
            aria-expanded={true}
            aria-controls="ws-results"
            aria-activedescendant={rows.length ? 'ws-hit-' + index : undefined}
            placeholder={placeholder}
            maxLength={180}
            value={term}
            onChange={(e) => {
              setTerm(e.target.value)
              reset()
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || !rows.length) return
              if (e.key === 'Enter') {
                location.hash = rows[index].url
                close()
              } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault()
                const i = (index + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length
                select(i)
                document.getElementById('ws-hit-' + i)?.scrollIntoView({ block: 'nearest' })
              }
            }}
          />
          <button className="icon-btn" onClick={close} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <div className="ws-scope" role="group" aria-label="Search in">
          {scopes.map(
            ([value, label]) =>
              (designSessions || value !== 'sessions') && (
                <button
                  key={label}
                  aria-pressed={source === value}
                  onClick={() => {
                    setSource(value)
                    reset()
                  }}
                >
                  {label}
                </button>
              ),
          )}
          {source === 'tasks' && (
            <label>
              <input
                type="checkbox"
                checked={archived}
                onChange={(e) => {
                  setArchived(e.target.checked)
                  reset()
                }}
              />{' '}
              Include archived
            </label>
          )}
        </div>
        <div ref={list} className="ws-body">
          {!query && rows.length > 0 && <p className="eyebrow">Quick access</p>}
          {!query && !rows.length && source === 'tasks' && <p className="hint">No tasks to show.</p>}
          <div id="ws-results" role="listbox" aria-label={query ? 'Search results' : 'Quick access'}>
            {rows.map((row, i) => (
              <a
                key={i + row.url}
                id={'ws-hit-' + i}
                className="ws-row"
                role="option"
                tabIndex={-1}
                aria-selected={i === index}
                href={row.url}
                onClick={close}
                onMouseMove={() => select(i)}
              >
                {'kind' in row ? (
                  <SearchMatch result={row} query={query} />
                ) : (
                  <>
                    <row.Icon size={17} />
                    <strong>{row.title}</strong>
                    <ChevronRight size={16} />
                  </>
                )}
              </a>
            ))}
          </div>
          {query ? (
            <SearchMessages
              page={page}
              empty={!rows.length}
              onNext={() => {
                select(rows.length)
                input.current?.focus({ preventScroll: true })
              }}
            />
          ) : (
            docsMessage && (!source || source === 'documents') && <p className="hint">{docsMessage}</p>
          )}
        </div>
        <footer>
          <span>Use quotes for an exact phrase</span>
          <span>
            <ArrowUp />
            <ArrowDown /> Select <CornerDownLeft /> Open <kbd>Esc</kbd> Close
          </span>
        </footer>
      </div>
    </Modal>
  )
}
