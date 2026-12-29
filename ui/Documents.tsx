import { isValidElement, useState, useEffect, useMemo, type ComponentProps, type ReactNode } from 'react'
import Markdown from 'react-markdown'
import gfm from 'remark-gfm'
import { headings as markdownHeadings } from '../src/sections.ts'
import type { DocumentChange, DocumentCommit } from '../src/shared.ts'
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FileText,
  History,
  Link2,
  ListChecks,
  MessageSquare,
  Plus,
  Search,
  Send,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { api, type Doc, errorText, linkTo, Modal, stamp, taskAt, titleOf, useStudio } from './context.tsx'
import { documentSections } from './sections.ts'
import './documents.css'

const slug = (value: string) =>
  value
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{M}\p{N} _-]/gu, '')
    .replaceAll(' ', '-')
const textOf = (node: ReactNode): string =>
  Array.isArray(node)
    ? node.map(textOf).join('')
    : typeof node === 'string'
      ? node
      : isValidElement<{ children?: ReactNode }>(node)
        ? textOf(node.props.children)
        : ''
const statuses = ['agreed', 'proposed', 'playtesting', 'historical', 'unclassified']
const label = (s: string) => (s === 'unclassified' ? 'No status' : s[0].toUpperCase() + s.slice(1))
function Status({ status }: { status: string }) {
  return <small className={'tag ' + status}>{label(status)}</small>
}
function resolveLink(path: string, target: string, repo = '', branch = '') {
  if (!target || target.startsWith('//') || target.includes('\\')) return ''
  try {
    const url = new URL(target, 'https://studio.invalid/' + path)
    if (url.origin !== 'https://studio.invalid') return url.protocol === 'https:' ? url.href : ''
    const relative = decodeURIComponent(url.pathname.slice(1))
    if (relative.includes('..') || relative.includes('\\')) return ''
    if (relative.startsWith('docs/') && relative.endsWith('.md'))
      return linkTo(relative, decodeURIComponent(url.hash.slice(1)))
    if (relative.startsWith('docs/') && /\.(jpe?g|png|webp|mp4|avif|gif|webm)$/i.test(relative))
      return '/api/asset?path=' + encodeURIComponent(relative)
    return repo && branch
      ? 'https://github.com/' +
          repo +
          '/blob/' +
          encodeURIComponent(branch) +
          '/' +
          url.pathname.slice(1) +
          url.hash
      : ''
  } catch {
    return ''
  }
}

function Diagram({ source }: { source: string }) {
  const [image, set] = useState(''),
    [zoom, scale] = useState(1),
    [error, fail] = useState(false)
  useEffect(() => {
    let active = true
    set('')
    fail(false)
    async function draw() {
      if (source.length > 30000 || /%%\s*\{|^\s*---/m.test(source)) throw Error('Unsupported diagram directives')
      const { default: mermaid } = await import('mermaid')
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: 'neutral',
        htmlLabels: false,
        flowchart: { htmlLabels: false, useMaxWidth: false },
        suppressErrorRendering: true,
      })
      const { svg } = await mermaid.render('graph' + crypto.randomUUID().replaceAll('-', ''), source)
      // Mermaid serializes HTML void tags in its SVG. Images require XML.
      const xml = svg.replace(/<br\s*>/gi, '<br/>')
      if (new DOMParser().parseFromString(xml, 'image/svg+xml').querySelector('parsererror'))
        throw Error('Invalid diagram')
      if (active) set('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml))
    }
    draw().catch(() => {
      if (active) fail(true)
    })
    return () => {
      active = false
    }
  }, [source])
  if (error)
    return (
      <>
        <p className="warning">Diagram preview unavailable. Check the Mermaid source.</p>
        <pre>{source}</pre>
      </>
    )
  return (
    <div className="diagram">
      <div className="btn-row">
        <button className="icon-btn" title="Zoom out" onClick={() => scale((z) => Math.max(1, z - 0.5))}>
          <ZoomOut size={17} />
        </button>
        <button onClick={() => scale(1)}>{zoom * 100}%</button>
        <button className="icon-btn" title="Zoom in" onClick={() => scale((z) => Math.min(4, z + 0.5))}>
          <ZoomIn size={17} />
        </button>
      </div>
      <div>
        {image ? (
          <img src={image} style={{ width: zoom * 100 + '%' }} alt="Architecture diagram" />
        ) : (
          'Drawing diagram…'
        )}
      </div>
    </div>
  )
}
function Prose({ text, path }: { text: string; path: string }) {
  const { repo, branch, canEdit } = useStudio()
  const content = useMemo(() => {
    function heading(level: 2 | 3, node: ReactNode) {
      const Title = level === 2 ? 'h2' : 'h3'
      const name = textOf(node)
      return (
        <Title id={'s-' + slug(name)}>
          {node}
          <span className="heading-actions">
            <a
              href={linkTo(path, name)}
              className="anchor"
              aria-label={'Link to ' + name}
              title="Link to this section"
            >
              <Link2 size={16} />
            </a>
            {canEdit && (
              <a
                href={taskAt(path, name)}
                className="anchor"
                title="Create task for this section"
                aria-label={'Create task for ' + name}
              >
                <Plus size={16} />
              </a>
            )}
          </span>
        </Title>
      )
    }
    return (
      <Markdown
        remarkPlugins={[gfm]}
        skipHtml
        components={{
          h1: () => null,
          input: ({ checked }) => (
            <input type="checkbox" disabled checked={!!checked} aria-label="Checklist item" />
          ),
          h2: ({ children }) => heading(2, children),
          h3: ({ children }) => heading(3, children),
          a: ({ href, children }) => {
            const url = resolveLink(path, href || '', repo, branch)
            return url ? (
              <a
                href={url}
                {...(url.startsWith('https:') ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
              >
                {children}
              </a>
            ) : (
              <span>{children}</span>
            )
          },
          img: ({ src, alt }) => {
            const url = resolveLink(path, String(src))
            return url.startsWith('/api/asset?') ? (
              <img loading="lazy" src={url} alt={alt || ''} />
            ) : (
              <small>{alt}</small>
            )
          },
          table: ({ children }) => (
            <div className="table">
              <table>{children}</table>
            </div>
          ),
          pre: ({ children }) => {
            const props = isValidElement<ComponentProps<'code'>>(children) ? children.props : null
            return props?.className === 'language-mermaid' ? (
              <Diagram source={textOf(props.children)} />
            ) : (
              <pre>{children}</pre>
            )
          },
        }}
      >
        {text}
      </Markdown>
    )
  }, [text, path, repo, branch, canEdit])
  return <article className="prose">{content}</article>
}
type Comment = { id: number; actor: string; at: string; text: string }
function Comments({ thread }: { thread: string }) {
  const { canEdit, notify, activity, reload } = useStudio()
  const [comments, setComments] = useState<Comment[]>([])
  const [text, setText] = useState(''),
    [busy, setBusy] = useState(false)
  const url = '/api/comments?thread=' + encodeURIComponent(thread)
  const latestActivityId = activity[0]?.id
  useEffect(() => {
    let stale = false
    api<{ comments: Comment[] }>(url)
      .then((d) => {
        if (!stale) setComments(d.comments)
      })
      .catch((e) => {
        if (!stale) notify(errorText(e))
      })
    return () => {
      stale = true
    }
  }, [url, latestActivityId, notify])
  return (
    <section className="discussion">
      <h3>
        <MessageSquare size={16} />
        Discussion <small>{comments.length || ''}</small>
      </h3>
      {comments.map((c) => (
        <div key={c.id}>
          <strong>{c.actor}</strong>
          <small>{stamp(c.at)}</small>
          <p>{c.text}</p>
        </div>
      ))}
      {canEdit ? (
        <form
          onSubmit={async (e) => {
            e.preventDefault()
            if (!text.trim() || busy) return
            setBusy(true)
            try {
              await api(url, 'POST', { text })
              setText('')
              await reload()
            } catch (err) {
              notify(errorText(err))
            } finally {
              setBusy(false)
            }
          }}
        >
          <textarea
            aria-label="Comment"
            placeholder="Add a comment…"
            value={text}
            maxLength={4000}
            onChange={(e) => setText(e.target.value)}
          />
          <button aria-label="Post comment" className="icon-btn" disabled={busy || !text.trim()}>
            <Send size={16} />
          </button>
        </form>
      ) : !comments.length ? (
        <small>No comments yet</small>
      ) : null}
    </section>
  )
}

function UpdatedDocument({ doc }: { doc: Doc }) {
  const { path } = doc
  return (
    <a href={linkTo(path)} title={path}>
      <FileText size={14} />
      {titleOf(doc)}
    </a>
  )
}

// Reuse history when returning from a document. The reader replaces the array
// on a new revision, a local refresh or a change of signed-in user.
const recentByDocs = new WeakMap<Doc[], DocumentChange[]>()

function WhatsNew({ revision }: { revision: string }) {
  const { docs, local } = useStudio()
  const [changes, setChanges] = useState<DocumentChange[] | null | undefined>(() => recentByDocs.get(docs))
  const [expanded, expand] = useState(false)
  const [attempt, retry] = useState(0)
  useEffect(() => {
    if (recentByDocs.has(docs)) return
    const controller = new AbortController()
    const { signal } = controller
    api<{ revision: string; changes: DocumentChange[] }>('/api/docs/recent', 'GET', undefined, signal)
      .then((result) => {
        // A push can land between the library read and the history request.
        if (result.revision !== revision) return setChanges(null)
        recentByDocs.set(docs, result.changes)
        setChanges(result.changes)
      })
      .catch(() => {
        if (!signal.aborted) setChanges(null)
      })
    return () => controller.abort()
  }, [docs, revision, attempt])

  const byPath = new Map(docs.map((doc) => [doc.path, doc]))
  const hasMore = changes && (changes.length > 2 || changes.some((change) => change.paths.length > 4))
  return (
    <section className="block doc-updates" aria-labelledby="updates-title">
      <div className="between">
        <h2 id="updates-title">Recent changes {local && <small>Local commits</small>}</h2>
        {hasMore && (
          <button className="subtle-link" aria-expanded={expanded} onClick={() => expand(!expanded)}>
            {expanded ? 'Show less' : 'Show more'}
            {expanded ? <ChevronUp /> : <ChevronDown />}
          </button>
        )}
      </div>
      {changes === null ? (
        <p className="hint">
          Recent changes are unavailable.{' '}
          <button
            className="accent"
            onClick={() => {
              setChanges(undefined)
              retry(attempt + 1)
            }}
          >
            Retry
          </button>
        </p>
      ) : !changes ? (
        <p className="hint" role="status">
          Loading recent changes…
        </p>
      ) : !changes.length ? (
        <p className="hint">No commits for current documents yet.</p>
      ) : (
        <ol>
          {(expanded ? changes : changes.slice(0, 2)).map(({ sha, at, message, paths }) => (
            <li key={sha}>
              <time dateTime={at} title={new Date(at).toLocaleString()}>
                {stamp(at)}
              </time>
              <div>
                <strong>{message}</strong>
                <div className="update-links">
                  {(expanded ? paths : paths.slice(0, 4)).map((path) => {
                    const doc = byPath.get(path)
                    return doc && <UpdatedDocument key={path} doc={doc} />
                  })}
                  {!expanded && paths.length > 4 && <small>+{paths.length - 4} more</small>}
                </div>
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}

export function Library({ revision }: { revision: string }) {
  const { docs } = useStudio()
  const [query, setQuery] = useState(''),
    [status, filter] = useState('')
  const words = query.trim().toLowerCase().split(/\s+/)
  const matches = docs.filter(
    (doc) =>
      (!status || status === doc.status) &&
      words.every((w) => (doc.path + ' ' + doc.text).toLowerCase().includes(w)),
  )
  const groups = documentSections(matches)
  return (
    <div className="library">
      <h1>Documents</h1>
      <div className="doc-filters">
        <label>
          <Search size={16} />
          <input
            aria-label="Filter documentation"
            placeholder="Search document text or path"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <select aria-label="Decision status" value={status} onChange={(e) => filter(e.target.value)}>
          <option value="">All statuses</option>
          {statuses.map((s) => (
            <option key={s} value={s}>
              {label(s)}
            </option>
          ))}
        </select>
      </div>
      {!query.trim() && !status && <WhatsNew key={revision} revision={revision} />}
      {groups.map(({ folder, title: group, index, pages: items }) =>
        items.length || index ? (
          <section className="block" key={folder}>
            <div className="between">
              <h2>
                {group} {items.length > 0 && <small>{items.length}</small>}
              </h2>
              {index && (
                <a className="subtle-link" href={linkTo(index.path)} aria-label={'Open ' + group + ' index'}>
                  {folder === 'docs' ? titleOf(index) : 'Open index'} <ArrowRight />
                </a>
              )}
            </div>
            {items.length > 0 && (
              <div className="catalog">
                {items.map((d) => (
                  <a href={linkTo(d.path)} key={d.path}>
                    <FileText size={19} />
                    <div>
                      <b>{titleOf(d)}</b>
                      <small>{d.path}</small>
                    </div>
                    <Status status={d.status} />
                    <ChevronRight size={16} />
                  </a>
                ))}
              </div>
            )}
          </section>
        ) : null,
      )}
      {!matches.length && <p className="hint">No documents match this view.</p>}
    </div>
  )
}

function HistoryView({ path, close }: { path: string; close: () => void }) {
  const { notify, local, repo } = useStudio()
  const [changes, set] = useState<DocumentCommit[]>()
  useEffect(() => {
    api<{ history: DocumentCommit[] }>('/api/history?path=' + encodeURIComponent(path))
      .then((d) => set(d.history))
      .catch((e) => {
        set([])
        notify(errorText(e))
      })
  }, [path, notify])
  return (
    <Modal title="Document history" close={close}>
      <div className="connect">
        <div className="between">
          <h2>Document history</h2>
          <button className="icon-btn" onClick={close} aria-label="Close">
            <X />
          </button>
        </div>
        <small>{path}</small>
        {!changes ? (
          'Loading…'
        ) : changes.length ? (
          changes.map((c) => (
            <div className="commit" key={c.sha}>
              <strong>{c.message}</strong>
              <small>
                {c.author} · {stamp(c.at)} ·{' '}
                <a
                  href={local ? undefined : 'https://github.com/' + repo + '/commit/' + c.sha}
                  target="_blank"
                  rel="noreferrer"
                >
                  {c.sha.slice(0, 7)}
                </a>
              </small>
            </div>
          ))
        ) : (
          <p>No commits available for this file.</p>
        )}
      </div>
    </Modal>
  )
}
export function Reader({ path, section }: { path: string; section: string }) {
  const { docs, canEdit, tasks, local, notify } = useStudio()
  const [history, setHistory] = useState(false)
  const doc = docs.find((d) => d.path === path)
  const sections = documentSections(docs)
  const group = doc && sections.find((s) => s.pages.includes(doc))
  const isIndex = path === 'docs/index.md' || sections.some((s) => s.index?.path === path)
  const parent =
    group?.index ??
    (isIndex && path !== 'docs/index.md' ? docs.find((d) => d.path === 'docs/index.md') : undefined)
  const headings = markdownHeadings(doc?.text ?? '')
    .filter((h) => h.level === 2 || h.level === 3)
    .map((h) => ({
      ...h,
      name: h.name.replace(/[*_\x60]/g, ''),
    }))
  const incoming = docs.filter(
    (d) =>
      d !== doc &&
      d !== parent &&
      [...d.text.matchAll(/\]\(([^)]+)\)/g)].some((m) => resolveLink(d.path, m[1]).split('?')[0] === linkTo(path)),
  )
  const related = tasks.filter((t) => !t.archived && t.docPath === path)
  const here = headings.find((h) => slug(h.name) === slug(section))
  const sha = doc?.sha
  useEffect(() => {
    if (!section || sha === undefined) return
    const target = document.getElementById('s-' + slug(section))
    if (target) target.scrollIntoView({ block: 'start' })
    else notify('The linked section has moved or been renamed.')
  }, [path, section, sha, notify])
  if (!doc) return <Missing />
  const position = group?.pages.indexOf(doc) ?? -1
  const previous = group?.pages[position - 1]
  const next = group?.pages[position + 1]
  return (
    <>
      <div className="doc-tools">
        <a className="subtle-link" href={parent ? linkTo(parent.path) : '#/docs'}>
          <ArrowLeft />
          {parent ? titleOf(parent) : 'Documents'}
        </a>
        <Status status={doc.status} />
        <span className="push" />
        <button className="btn" onClick={() => setHistory(true)}>
          <History size={16} />
          History
        </button>
      </div>
      {headings.length > 0 && (
        <select
          className="section-picker"
          aria-label="Jump to section"
          value=""
          onChange={(e) => {
            const name = e.target.value
            if (name === section) document.getElementById('s-' + slug(name))?.scrollIntoView()
            else location.hash = linkTo(path, name)
          }}
        >
          <option value="" disabled>
            On this page
          </option>
          {headings.map((h) => (
            <option key={h.start} value={h.name}>
              {h.level === 3 ? '　' : ''}
              {h.name}
            </option>
          ))}
        </select>
      )}
      <div className="reader">
        <div>
          <div className="doc-title">
            <h1>{titleOf(doc)}</h1>
            <small>
              {local ? 'Local file' : 'Published'} · {doc.path}
            </small>
          </div>
          <Prose text={doc.text} path={path} />
          {(previous || next) && (
            <nav aria-label="Adjacent documents" className="doc-neighbors">
              {previous && (
                <a href={linkTo(previous.path)}>
                  <ArrowLeft size={16} />
                  <span>
                    <small>Previous</small>
                    {titleOf(previous)}
                  </span>
                </a>
              )}
              {next && (
                <a className="next" href={linkTo(next.path)}>
                  <span>
                    <small>Next</small>
                    {titleOf(next)}
                  </span>
                  <ArrowRight size={16} />
                </a>
              )}
            </nav>
          )}
          {incoming.length > 0 && (
            <details className="backlinks" open>
              <summary>
                Referenced by <small>{incoming.length}</small>
              </summary>
              {incoming.map((d) => (
                <a href={linkTo(d.path)} key={d.path}>
                  <FileText size={15} />
                  {titleOf(d)}
                </a>
              ))}
            </details>
          )}
        </div>
        <aside className="doc-aside" aria-label="Document sidebar">
          {headings.length > 0 && (
            <section>
              <h3>
                <BookOpen size={16} /> On this page
              </h3>
              <div className="toc">
                {headings
                  .filter((h) => group || h.level === 2 || here === h)
                  .map((h, i) => (
                    <a
                      className={h === here ? 'accent' : ''}
                      data-level={h.level}
                      key={i}
                      href={linkTo(path, h.name)}
                    >
                      {h.name}
                    </a>
                  ))}
              </div>
            </section>
          )}
          <section>
            <h3>
              <ListChecks size={17} /> Related tasks
            </h3>
            {related.map((t) => (
              <a key={t.id} className="related" href={'#/tasks/' + t.id}>
                <small>
                  {t.id} · {t.status.replace('_', ' ')}
                </small>
                {t.title}
                {t.section && !headings.some((h) => h.name === t.section) && <small>Section moved</small>}
              </a>
            ))}
            {!related.length && <small>No tasks linked yet</small>}
            {canEdit && (
              <a href={taskAt(path, here?.name)} className="subtle-link new-related">
                <Plus /> {here ? 'Task for this section' : 'Link a new task'}
              </a>
            )}
          </section>
          <Comments thread={path} />
        </aside>
      </div>
      {history && <HistoryView path={path} close={() => setHistory(false)} />}
    </>
  )
}
function Missing() {
  return (
    <div className="prose">
      <h1>Document unavailable</h1>
      <p>
        Check the path or open the <a href="#/docs">document library</a>.
      </p>
    </div>
  )
}
