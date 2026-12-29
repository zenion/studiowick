import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Archive,
  ArchiveRestore,
  ArrowDownWideNarrow,
  ArrowUpRight,
  BookOpen,
  Bug,
  Check,
  Circle,
  CircleCheck,
  CircleDashed,
  CircleDot,
  ClipboardList,
  Clock3,
  Columns3,
  Ellipsis,
  Expand,
  Inbox,
  Keyboard,
  Lightbulb,
  Link2,
  List,
  ListFilter,
  MessageSquare,
  Plus,
  Search,
  SquareCheck,
  UserRound,
  X,
} from 'lucide-react'
import { catchUp, comparePriority, matchTask, type Task, type Match } from '../src/search.ts'
import { api, errorText, linkTo, useStudio, type Doc } from './context.tsx'
import './tasks.css'

const stages = { inbox: 'Inbox', todo: 'To do', in_progress: 'In progress', done: 'Done' }
const kinds = { task: 'Task', bug: 'Bug', feature: 'Feature', idea: 'Idea' }
const priorities = { none: 'No priority', high: 'High', medium: 'Medium', low: 'Low' }
const stageIcons = { inbox: Inbox, todo: CircleDashed, in_progress: CircleDot, done: CircleCheck }
const typeIcons = { task: SquareCheck, bug: Bug, feature: Circle, idea: Lightbulb }
const order = Object.keys(stages) as Task['status'][]
const names = {
  title: 'Title',
  description: 'Description',
  type: 'Type',
  priority: 'Priority',
  area: 'Area',
  status: 'Status',
  assignee: 'Assignee',
  docPath: 'Document',
  section: 'Section',
}
const fields = Object.keys(names) as (keyof typeof names)[]
type Draft = Pick<Task, keyof typeof names>
const blank: Draft = {
  title: '',
  description: '',
  type: 'task',
  priority: 'none',
  area: '',
  status: 'inbox',
  assignee: '',
  docPath: '',
  section: '',
}
const emptyFilters = { type: '', status: '', area: '', assignee: '', priority: '', docPath: '' }
type Filter = keyof typeof emptyFilters
type Duplicate = { candidates: Task[]; draft: Draft }
type FollowUp = { id: string; draft: Draft }
type SaveNew = (draft: Draft, separate?: boolean) => Promise<void>
const options = (values: Record<string, string>) =>
  Object.entries(values).map(([key, label]) => (
    <option value={key} key={key}>
      {label}
    </option>
  ))
const unique = (values: string[]) => Array.from(new Set(values.filter(Boolean))).sort()
const compact = () => window.matchMedia('(max-width: 1000px)')
const openTask = (id: string) => {
  location.hash = '#/tasks/' + id
}
const headings = (doc?: Doc) =>
  unique(
    Array.from(
      (doc?.text || '').replace(/^\x60{3}[\s\S]*?^\x60{3}/gm, '').matchAll(/^#{1,6}\s+(.+)$/gm),
      (match) => match[1].replace(/\*\*|_|[\x60]/g, '').trim(),
    ),
  )

function Modal({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    element.querySelector<HTMLElement>('[data-focus]')?.focus()
    return () => element.close()
  }, [])
  return (
    <dialog
      ref={dialog}
      className="tk-modal"
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
    >
      <div className="tk-head">
        <h2>{title}</h2>
        <button type="button" className="icon-btn" aria-label="Close" onClick={close}>
          <X size={18} />
        </button>
      </div>
      {children}
    </dialog>
  )
}

function Priority({ value }: { value: Task['priority'] }) {
  const size = { high: 3, medium: 2, low: 1, none: 0 }[value]
  return (
    <span
      role="img"
      aria-label={priorities[value]}
      title={priorities[value]}
      className={'tk-priority tk-' + value}
    >
      {size ? [1, 2, 3].map((n) => <i key={n} style={{ height: n * 4, opacity: n <= size ? 1 : 0.18 }} />) : '·'}
    </span>
  )
}

function TaskButton({ task, choose, note = false }: { task: Task; choose: () => void; note?: boolean }) {
  return (
    <button className="tk-choice" onClick={choose}>
      <span className="tk-id">{task.id}</span>
      <span>
        {task.title}
        <small>{note ? task.notes[0] || task.area : stages[task.status]}</small>
      </span>
      <Priority value={task.priority} />
    </button>
  )
}

function Summary({ close, inbox }: { close: () => void; inbox: () => void }) {
  const { tasks } = useStudio()
  const plan = catchUp(tasks)
  function group(title: string, rows: Task[]) {
    if (!rows.length) return null
    return (
      <>
        <h3>{title}</h3>
        {rows.map((t) => (
          <TaskButton
            key={t.id}
            task={t}
            note
            choose={() => {
              close()
              openTask(t.id)
            }}
          />
        ))}
      </>
    )
  }
  return (
    <Modal title="Catch up" close={close}>
      {group(
        plan.inProgressCount > 5 ? 'In progress · 5 of ' + plan.inProgressCount : 'In progress',
        plan.inProgress,
      )}
      {group('Up next', plan.upNext)}
      {group('Oldest capture', plan.oldestInbox ? [plan.oldestInbox] : [])}
      {!plan.inProgressCount && !plan.upNext.length && !plan.inboxCount && <p>No open tasks.</p>}
      <div className="tk-head">
        <span>{plan.inboxCount} in Inbox</span>
        {!!plan.inboxCount && (
          <button className="btn" onClick={inbox}>
            Review Inbox
          </button>
        )}
      </div>
    </Modal>
  )
}

function Help({ close }: { close: () => void }) {
  return (
    <Modal title="Task shortcuts" close={close}>
      {Object.entries({
        C: 'Quick capture',
        N: 'New task with details',
        '/': 'Search tasks and comments',
        '↑ ↓': 'Select a search result',
        Enter: 'Open the selected or only result',
        'Ctrl + Enter': 'Save changes',
        Esc: 'Close a dialog or clear search',
      }).map(([key, label]) => (
        <div className="tk-head" key={key}>
          <span>{label}</span>
          <kbd>{key}</kbd>
        </div>
      ))}
    </Modal>
  )
}

function describe(key: string, value: unknown) {
  const groups: Record<string, Record<string, string>> = { type: kinds, status: stages, priority: priorities }
  return groups[key]?.[String(value)] || String(value || 'Unset')
}

function Timeline({ task }: { task: Task }) {
  return (
    <div className="tk-timeline">
      <h3>Activity</h3>
      {task.history?.map(({ source, at, changes, note }, index) => (
        <article key={index}>
          <small>
            <strong>{source}</strong> · {new Date(at).toLocaleString()}
          </small>
          {changes.title?.from === null ? (
            <p>Created this task</p>
          ) : (
            Object.entries(changes).map(([field, { from, to }]) => (
              <p key={field}>
                {field === 'archived'
                  ? to
                    ? 'Archived'
                    : 'Restored'
                  : field === 'description'
                    ? 'Edited the description'
                    : (names[field as keyof Draft] || field) +
                      ' changed from ' +
                      describe(field, from) +
                      ' to ' +
                      describe(field, to)}
              </p>
            ))
          )}
          {note && <div>{note}</div>}
        </article>
      ))}
    </div>
  )
}

function Editor({
  id,
  query,
  quick,
  followUp,
  create,
  close,
  saved,
}: {
  id: string
  query: URLSearchParams
  quick: string
  followUp?: FollowUp
  create: SaveNew
  close: () => void
  saved: () => void
}) {
  const { tasks, members, docs, docsMessage, canEdit, reload, notify } = useStudio()
  const [task, setTask] = useState<Task>()
  const [data, setData] = useState<Draft>(() => ({
    ...blank,
    title: quick || query.get('title') || '',
    docPath: query.get('doc') || '',
    section: query.get('section') || '',
  }))
  const [note, setNote] = useState('')
  const [problem, setProblem] = useState('')
  const [conflicts, setConflicts] = useState<(keyof Draft)[]>([])
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const existing = id !== 'new'
  const doc = docs.find((d) => d.path === data.docPath)
  const sections = headings(doc)
  const assign = (name: keyof Draft, value: string) =>
    setData((prev) => ({ ...prev, [name]: value, ...(name === 'docPath' ? { section: '' } : {}) }))

  useEffect(() => {
    if (!existing) return
    let active = true
    api<Task>('/api/tasks/' + encodeURIComponent(id))
      .then((row) => {
        if (!active) return
        const changes: Draft = { ...blank }
        Object.assign(changes, Object.fromEntries(fields.map((key) => [key, row[key]])))
        if (followUp?.id === id) {
          const draft = followUp.draft
          setNote([draft.title === row.title ? '' : draft.title, draft.description].filter(Boolean).join('\n'))
          if (!changes.docPath) {
            changes.docPath = draft.docPath
            changes.section = draft.section
          }
        }
        setData(changes)
        setTask(row)
      })
      .catch((e) => {
        if (active) setProblem(errorText(e))
      })
    return () => {
      active = false
    }
  }, [id, existing, followUp])
  useEffect(() => {
    if (followUp && task) input.current?.focus()
  }, [followUp, task])

  async function reconcile(original: Task) {
    const latest = await api<Task>('/api/tasks/' + original.id)
    const merged = { ...data }
    const overlaps: (keyof Draft)[] = []
    for (const key of fields) {
      if (data[key] === original[key]) Object.assign(merged, { [key]: latest[key] })
      else if (latest[key] !== original[key] && latest[key] !== data[key]) overlaps.push(key)
    }
    setData(merged)
    setTask(latest)
    setConflicts(overlaps)
    setProblem(
      'Another session changed this task. We kept your draft and loaded the other changes. Review before saving again.',
    )
  }
  async function save(archive = false) {
    if (busy || !canEdit || (existing && !task)) return
    if (!data.title.trim()) return setProblem('Enter a title.')
    if (note.length > 4000) return setProblem('Shorten this comment to 4,000 characters before saving.')
    setBusy(true)
    setProblem('')
    try {
      if (!task) return await create(data)
      const patch = Object.fromEntries(
        fields.filter((key) => data[key] !== task[key]).map((key) => [key, data[key]]),
      )
      if (!archive && !note.trim() && !Object.keys(patch).length) {
        close()
        return
      }
      try {
        await api('/api/tasks/' + task.id, 'PATCH', {
          version: task.version,
          ...patch,
          note,
          ...(archive ? { archived: !task.archived } : {}),
        })
      } catch (e) {
        if ((e as { status?: number }).status === 409) return await reconcile(task)
        throw e
      }
      saved()
      notify(task.id + (archive ? (task.archived ? ' restored' : ' archived') : ' saved'))
      await reload()
    } catch (e) {
      setProblem(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  async function copyLink() {
    try {
      await navigator.clipboard.writeText(location.href)
      setCopied(true)
    } catch {
      setProblem('Copy the link from the address bar.')
    }
  }
  const waiting = existing && !task
  return (
    <Modal title={existing ? id + (task?.archived ? ' · Archived' : '') : 'New task'} close={close}>
      {waiting ? (
        <p>{problem || 'Opening task…'}</p>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault()
              void save()
            }
          }}
        >
          <fieldset disabled={!canEdit || busy}>
            <label>
              Title
              <input
                data-focus
                required
                maxLength={240}
                value={data.title}
                onChange={(e) => assign('title', e.target.value)}
              />
            </label>
            <label>
              Description
              <textarea
                rows={3}
                maxLength={16000}
                placeholder="What happened, or what should change?"
                value={data.description}
                onChange={(e) => assign('description', e.target.value)}
              />
            </label>
            <div className="tk-fields">
              {(['status', 'type', 'priority'] as const).map((key) => (
                <label key={key}>
                  {names[key]}
                  <select value={data[key]} onChange={(e) => assign(key, e.target.value)}>
                    {options({ status: stages, type: kinds, priority: priorities }[key])}
                  </select>
                </label>
              ))}
              <label>
                Area
                <input
                  maxLength={80}
                  list="tk-areas"
                  placeholder="Add an area"
                  value={data.area}
                  onChange={(e) => assign('area', e.target.value)}
                />
              </label>
              <datalist id="tk-areas">
                {unique(tasks.map((t) => t.area)).map((area) => (
                  <option key={area}>{area}</option>
                ))}
              </datalist>
              <label className="tk-wide">
                Assignee
                <select value={data.assignee} onChange={(e) => assign('assignee', e.target.value)}>
                  <option value="">Unassigned</option>
                  {members.map((person) => (
                    <option key={person.id} value={person.login}>
                      @{person.login}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label>
              Related document
              <select
                disabled={!!docsMessage}
                value={data.docPath}
                onChange={(e) => assign('docPath', e.target.value)}
              >
                <option value="">{docsMessage || 'No document'}</option>
                {data.docPath && !doc && (
                  <option value={data.docPath}>
                    {data.docPath} · {docsMessage || 'Missing'}
                  </option>
                )}
                {docs.map((d) => (
                  <option key={d.path} value={d.path}>
                    {d.title}
                  </option>
                ))}
              </select>
            </label>
            {data.docPath && (
              <label>
                Section
                <input
                  maxLength={360}
                  list="tk-sections"
                  value={data.section}
                  onChange={(e) => assign('section', e.target.value)}
                  placeholder="Optional heading"
                />
                <datalist id="tk-sections">
                  {sections.map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </datalist>
              </label>
            )}
          </fieldset>
          {doc && (
            <a className="tk-doc" href={linkTo(doc.path, data.section)} target="_blank" rel="noreferrer">
              <BookOpen size={15} />{' '}
              {data.section && !sections.includes(data.section)
                ? 'Heading missing · Open document'
                : 'Open document'}{' '}
              <ArrowUpRight size={14} />
            </a>
          )}
          {existing && canEdit && (
            <label>
              Add a comment
              <textarea
                ref={input}
                value={note}
                rows={2}
                maxLength={4000}
                placeholder="Add a note or an update…"
                disabled={busy}
                onChange={(e) => setNote(e.target.value)}
              />
            </label>
          )}
          {problem && (
            <div className="tk-warning" role="alert">
              {problem}
              {task &&
                conflicts.map((key) => (
                  <div key={key}>
                    <strong>{names[key]}</strong> · {describe(key, task[key])}
                    <button
                      type="button"
                      onClick={() => {
                        assign(key, task[key])
                        setConflicts(conflicts.filter((k) => k !== key))
                      }}
                    >
                      Use latest {names[key].toLowerCase()}
                    </button>
                  </div>
                ))}
            </div>
          )}
          {task && <Timeline task={task} />}
          <div className="tk-actions">
            {task && canEdit && (
              <button type="button" className="btn" disabled={busy} onClick={() => void save(true)}>
                {task.archived ? <ArchiveRestore size={16} /> : <Archive size={16} />}{' '}
                {task.archived ? 'Restore' : 'Archive'}
              </button>
            )}
            {task && (
              <button
                type="button"
                className="icon-btn"
                title="Copy link"
                aria-label="Copy link"
                onClick={copyLink}
              >
                {copied ? <Check size={16} /> : <Link2 size={16} />}
              </button>
            )}
            {canEdit && (
              <button className="btn primary" type="submit" disabled={busy}>
                {existing ? 'Save changes' : 'Create task'}
              </button>
            )}
          </div>
        </form>
      )}
    </Modal>
  )
}

export default function Tasks({ id, query }: { id: string; query: URLSearchParams }) {
  const { tasks, canEdit, me, members, docs, docsMessage, reload, notify } = useStudio()
  const [layout, setLayout] = useState<'board' | 'list'>()
  const [narrow, setNarrow] = useState(() => compact().matches)
  const [archived, setArchived] = useState(false)
  const [older, setOlder] = useState(false)
  const [filtering, setFiltering] = useState(false)
  const [filters, setFilters] = useState(emptyFilters)
  const [sort, setSort] = useState('updated')
  const [quick, setQuick] = useState('')
  const [busy, setBusy] = useState(false)
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState('')
  const [panel, setPanel] = useState<'summary' | 'help'>()
  const [duplicate, setDuplicate] = useState<Duplicate>()
  const [followUp, setFollowUp] = useState<FollowUp>()
  const [saveError, setSaveError] = useState('')
  const capture = useRef<HTMLInputElement>(null)
  const find = useRef<HTMLInputElement>(null)
  const drag = useRef<Task | null>(null)
  const [drop, setDrop] = useState('')
  const retry = useRef({ payload: '', requestId: '' })
  const board = !archived && (layout ? layout === 'board' : !narrow)
  const editor = id && (id !== 'new' || canEdit)
  const selectedFilters = (Object.keys(filters) as Filter[]).filter((key) => filters[key])
  const filtered = !!(selectedFilters.length || search.trim())
  const pool = tasks.filter((task) => task.archived === archived)
  const matches = new Map<string, Match>()
  const visible = pool.filter((task) => {
    if (selectedFilters.some((key) => (task[key] || ':none') !== filters[key])) return false
    if (!search.trim()) return true
    const match = matchTask(task, search)
    if (match) matches.set(task.id, match)
    return !!match
  })
  const collapse = !filtered && !archived
  const done = visible.filter((t) => t.status === 'done')
  const ordered = visible.filter((task) => !collapse || older || task.status !== 'done' || done.indexOf(task) < 3)
  if (sort === 'title') ordered.sort((a, b) => a.title.localeCompare(b.title))
  if (sort === 'created') ordered.sort((a, b) => Number(b.id.slice(3)) - Number(a.id.slice(3)))
  if (sort === 'priority') ordered.sort(comparePriority)
  const displayed = order.flatMap((status) => ordered.filter((t) => t.status === status))

  useEffect(() => {
    const media = compact()
    const resize = () => setNarrow(media.matches)
    media.addEventListener('change', resize)
    return () => media.removeEventListener('change', resize)
  }, [])
  useEffect(() => {
    function keydown(e: KeyboardEvent) {
      if (
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        e.repeat ||
        e.isComposing ||
        document.querySelector('dialog[open]')
      )
        return
      if ((e.target as HTMLElement)?.matches('input,textarea,select,[contenteditable]')) return
      const key = e.key.toLowerCase()
      if (canEdit && key === 'c') capture.current?.focus()
      else if (canEdit && key === 'n') openTask('new')
      else if (key === '/' && find.current) find.current.focus()
      else if (key === '?') setPanel('help')
      else return
      e.preventDefault()
    }
    document.addEventListener('keydown', keydown)
    return () => document.removeEventListener('keydown', keydown)
  }, [canEdit])
  useEffect(() => {
    if (!id) {
      setFollowUp(undefined)
      if (find.current?.value) find.current.focus()
    }
  }, [id])

  function reset() {
    setFilters(emptyFilters)
    setSearch('')
    setSelected('')
  }
  function close() {
    location.hash = '#/tasks'
  }
  function saved() {
    if (followUp) {
      setQuick('')
      retry.current.payload = ''
    }
    close()
  }
  async function create(draft: Draft, separate = false) {
    if (busy) return
    setSaveError('')
    setBusy(true)
    const payload = JSON.stringify(draft)
    if (retry.current.payload !== payload) retry.current = { payload, requestId: crypto.randomUUID() }
    try {
      const t = await api<Task>('/api/tasks', 'POST', {
        ...draft,
        requestId: retry.current.requestId,
        allowDuplicate: separate,
      })
      retry.current.payload = ''
      setDuplicate(undefined)
      if (id) close()
      setArchived(false)
      setQuick('')
      notify(t.id + ' added to ' + stages[t.status])
      await reload()
      capture.current?.focus()
    } catch (e) {
      const { candidates } = e as { candidates?: Task[] }
      if (candidates?.length) setDuplicate({ draft, candidates })
      else if (separate) setSaveError(errorText(e))
      else throw e
    } finally {
      setBusy(false)
    }
  }
  async function move(task: Task, status: string) {
    if (!canEdit || task.status === status) return
    const patch = status === 'archive' ? { archived: !task.archived } : { status }
    try {
      await api('/api/tasks/' + task.id, 'PATCH', { ...patch, version: task.version })
      notify(
        task.id +
          (status === 'archive'
            ? task.archived
              ? ' restored'
              : ' archived'
            : ' moved to ' + stages[status as Task['status']]),
      )
    } catch (e) {
      notify(errorText(e))
    }
    await reload()
  }
  function card(t: Task) {
    const Kind = typeIcons[t.type]
    const match = matches.get(t.id)
    return (
      <article
        key={t.id}
        id={'tk-' + t.id}
        className={'tk-card' + (selected === t.id ? ' tk-selected' : '')}
        draggable={board && canEdit}
        onDragStart={(event) => {
          drag.current = t
          event.dataTransfer.effectAllowed = 'move'
          event.dataTransfer.setData('text/plain', t.id)
        }}
        onDragEnd={() => {
          drag.current = null
          setDrop('')
        }}
      >
        <button className="tk-open" onClick={() => openTask(t.id)}>
          <span className="tk-top">
            <span className={'tk-kind tk-' + t.type}>
              <Kind size={13} />
              {kinds[t.type]}
            </span>
            <span className="tk-id">{t.id}</span>
          </span>
          <span className="tk-title">
            {t.title}
            {match && ['description', 'note', 'section', 'docPath'].includes(match.field) && (
              <small>
                {match.field === 'note' ? 'Comment' : match.field === 'description' ? 'Description' : 'Document'} ·{' '}
                {match.excerpt}
              </small>
            )}
          </span>
          <span className="tk-meta">
            <Priority value={t.priority} />
            {t.area && (
              <span className="tk-text" title={t.area}>
                {t.area}
              </span>
            )}
            {t.docPath && <BookOpen size={14} aria-label="Linked document" />}
            {!!t.notes.length && (
              <span>
                <MessageSquare size={13} /> {t.notes.length}
              </span>
            )}
            <span className="tk-person" title={t.assignee ? '@' + t.assignee : 'Unassigned'}>
              {t.assignee ? '@' + t.assignee : <UserRound size={14} />}
            </span>
            <time title={new Date(t.updatedAt).toLocaleString()}>
              {new Date(t.updatedAt).toLocaleDateString('en', { month: 'short', day: 'numeric' })}
            </time>
          </span>
        </button>
        {canEdit && (
          <label className="tk-move" title="Move or archive">
            <Ellipsis size={17} />
            <select
              value={t.status}
              aria-label={'Actions for ' + t.id}
              onChange={(e) => void move(t, e.target.value)}
            >
              {options(stages)}
              <option value="archive">{t.archived ? 'Restore' : 'Archive'}</option>
            </select>
          </label>
        )}
      </article>
    )
  }
  return (
    <section className="tk">
      <div className="tk-head">
        <h1>Tasks</h1>
        <div className="tk-row">
          {tasks.some((t) => !t.archived) && (
            <button className="btn" onClick={() => setPanel('summary')}>
              <Clock3 size={16} /> Catch up
            </button>
          )}
          <button
            className="icon-btn"
            aria-label="Task shortcuts"
            title="Task shortcuts (?)"
            onClick={() => setPanel('help')}
          >
            <Keyboard size={19} />
          </button>
        </div>
      </div>
      {canEdit && (
        <form
          className="tk-quick"
          onSubmit={(e) => {
            e.preventDefault()
            if (!quick.trim()) {
              capture.current?.focus()
              return
            }
            void create({ ...blank, title: quick }).catch((e) => notify(errorText(e)))
          }}
        >
          <Inbox size={19} />
          <input
            ref={capture}
            readOnly={busy}
            placeholder="Capture a task, bug or idea…"
            aria-label="Task title"
            maxLength={240}
            value={quick}
            onChange={(e) => setQuick(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') e.currentTarget.blur()
            }}
          />
          {!quick && <kbd>C</kbd>}
          <button
            type="button"
            className="icon-btn"
            onClick={() => openTask('new')}
            title="Add details (N)"
            aria-label="Add details"
          >
            <Expand size={16} />
          </button>
          <button className="btn primary" disabled={busy}>
            <Plus size={16} />
            Add to Inbox
          </button>
        </form>
      )}
      {!!tasks.length && (
        <>
          <div className="tk-toolbar">
            <div className="tk-switch">
              <button
                aria-pressed={board}
                onClick={() => {
                  setArchived(false)
                  setLayout('board')
                }}
              >
                <Columns3 size={15} />
                Board
              </button>
              <button
                aria-pressed={!board && !archived}
                onClick={() => {
                  setArchived(false)
                  setLayout('list')
                }}
              >
                <List size={16} />
                List
              </button>
              <button aria-pressed={archived} onClick={() => setArchived(!archived)}>
                <Archive size={15} />
                Archive
              </button>
            </div>
            <label className="tk-search">
              <Search size={16} />
              <input
                ref={find}
                type="search"
                placeholder="Search tasks and notes"
                aria-label="Search tasks and notes"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value)
                  setSelected('')
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    setSearch('')
                    setSelected('')
                    e.currentTarget.blur()
                    return
                  }
                  if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(e.key) || !displayed.length) return
                  e.preventDefault()
                  const index = displayed.findIndex((t) => t.id === selected)
                  if (e.key === 'Enter' && (index >= 0 || displayed.length === 1))
                    return openTask(displayed[Math.max(0, index)].id)
                  const back = e.key === 'ArrowUp'
                  const start = index < 0 ? (back ? 0 : -1) : index
                  const next = displayed[(start + displayed.length + (back ? -1 : 1)) % displayed.length]
                  setSelected(next.id)
                  document.getElementById('tk-' + next.id)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
                }}
              />
              {!search && <kbd>/</kbd>}
            </label>
            <button className="btn" aria-expanded={filtering} onClick={() => setFiltering(!filtering)}>
              <ListFilter size={16} /> Filter {selectedFilters.length || ''}
            </button>
            <label className="tk-sort btn">
              <ArrowDownWideNarrow size={16} />
              {sort === 'updated' ? 'Sort' : sort}
              <select
                value={sort}
                aria-label={sort === 'updated' ? 'Sort' : 'Sort by ' + sort}
                onChange={(e) => setSort(e.target.value)}
              >
                {options({
                  updated: 'Last updated',
                  created: 'Newest first',
                  priority: 'Highest priority',
                  title: 'Title A–Z',
                })}
              </select>
            </label>
          </div>
          {filtering && (
            <div className="tk-filters">
              {(Object.keys(emptyFilters) as Filter[]).map((key) => (
                <label key={key}>
                  {names[key]}
                  <select
                    disabled={key === 'docPath' && !!docsMessage}
                    value={filters[key]}
                    onChange={(e) => setFilters({ ...filters, [key]: e.target.value })}
                  >
                    <option value="">{key === 'docPath' && docsMessage ? docsMessage : 'All'}</option>
                    {key === 'assignee' ? (
                      <>
                        <option value=":none">Unassigned</option>
                        <option value={me.login}>Me</option>
                        {members
                          .filter((m) => m.id !== me.id)
                          .map((m) => (
                            <option key={m.id} value={m.login}>
                              @{m.login}
                            </option>
                          ))}
                      </>
                    ) : key === 'area' ? (
                      unique(tasks.map((t) => t.area)).map((a) => <option key={a}>{a}</option>)
                    ) : key === 'docPath' ? (
                      docs.map((d) => (
                        <option key={d.path} value={d.path}>
                          {d.title}
                        </option>
                      ))
                    ) : (
                      options({ type: kinds, status: stages, priority: priorities }[key])
                    )}
                  </select>
                </label>
              ))}
              <button className="btn" onClick={reset}>
                Reset
              </button>
            </div>
          )}
        </>
      )}
      {filtered && (
        <p className="tk-info" aria-live="polite">
          {visible.length} of {pool.length} tasks · <button onClick={reset}>Clear search and filters</button>
        </p>
      )}
      {visible.length ? (
        <div className={board ? 'tk-board' : 'tk-list'}>
          {order.map((status) => {
            const items = ordered.filter((t) => t.status === status)
            if (!board && !items.length) return null
            const Stage = stageIcons[status]
            return (
              <section
                key={status}
                className={'tk-stage tk-' + status + (drop === status ? ' tk-drop' : '')}
                onDragOver={(e) => {
                  if (drag.current) {
                    e.preventDefault()
                    setDrop(status)
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault()
                  if (drag.current) void move(drag.current, status)
                  drag.current = null
                  setDrop('')
                }}
              >
                <h2>
                  <Stage size={17} />
                  {stages[status]}
                  <span>{status === 'done' ? done.length : items.length}</span>
                </h2>
                {items.map(card)}
                {!items.length && <p>No tasks</p>}
                {collapse && status === 'done' && done.length > 3 && (
                  <button className="tk-older" onClick={() => setOlder(!older)}>
                    {older ? 'Hide older tasks' : 'Show ' + (done.length - 3) + ' older'}
                  </button>
                )}
              </section>
            )
          })}
        </div>
      ) : (
        <div className="tk-empty">
          <ClipboardList size={28} />
          <h2>{filtered ? 'No matching tasks' : archived ? 'Archive is empty' : 'No open tasks yet'}</h2>
          <p>
            {filtered
              ? 'Try another search or remove a filter.'
              : archived
                ? 'Archived tasks keep their comments and history here.'
                : canEdit
                  ? 'Press C to capture a thought, or start a task from any document.'
                  : 'Tasks will appear here when the team adds them.'}
          </p>
          {canEdit && !filtered && !archived && (
            <button className="btn" onClick={() => setPanel('help')}>
              Keyboard shortcuts
            </button>
          )}
        </div>
      )}
      {editor && <Editor key={id} {...{ id, query, quick, followUp, create, close, saved }} />}
      {duplicate && (
        <Modal title="Already on the board?" close={() => setDuplicate(undefined)}>
          <p>Open a match to add a comment, or keep this as a separate task.</p>
          {duplicate.candidates.map((t) => (
            <TaskButton
              key={t.id}
              task={t}
              choose={() => {
                setDuplicate(undefined)
                setFollowUp({ id: t.id, draft: duplicate.draft })
                openTask(t.id)
              }}
            />
          ))}
          {saveError && <p role="alert">{saveError}</p>}
          <div className="tk-actions">
            <button className="btn" onClick={() => setDuplicate(undefined)}>
              Back
            </button>
            <button className="btn primary" disabled={busy} onClick={() => void create(duplicate.draft, true)}>
              Create separately
            </button>
          </div>
        </Modal>
      )}
      {panel === 'summary' && (
        <Summary
          close={() => setPanel(undefined)}
          inbox={() => {
            reset()
            setFilters({ ...emptyFilters, status: 'inbox' })
            setArchived(false)
            setLayout('list')
            setPanel(undefined)
          }}
        />
      )}
      {panel === 'help' && <Help close={() => setPanel(undefined)} />}
    </section>
  )
}
