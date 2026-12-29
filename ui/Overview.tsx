import { useRef, useState } from 'react'
import {
  Activity,
  ArrowUpRight,
  AudioLines,
  BookOpen,
  Check,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleDot,
  FileText,
  Inbox,
  ListChecks,
  Plus,
  Users,
} from 'lucide-react'
import { catchUp, type Task } from '../src/search.ts'
import { api, Avatar, errorText, linkTo, stamp, titleOf, useStudio } from './context.tsx'
import './overview.css'

const guides = 'https://github.com/zenion/studiowick/blob/main/'
const steps = [
  ['task', 'Create a task', ListChecks],
  ['docs', 'Edit a document', BookOpen],
  ['call', 'Record a call', AudioLines],
  ['team', 'Invite your team', Users],
] as const

function SetupGuide() {
  const { tasks, docs, notify, reload } = useStudio()
  const [step, choose] = useState<(typeof steps)[number][0]>('task')
  const [title, setTitle] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState<Task>()
  const attempt = useRef({ title: '', requestId: '' })
  const doc = docs.find((d) => d.path === 'docs/index.md') ?? docs[0]
  async function save() {
    const name = title.trim()
    if (busy) return
    if (!name) return setError('Enter a title for this task.')
    if (attempt.current.title !== name) attempt.current = { title: name, requestId: crypto.randomUUID() }
    setBusy(true)
    setError('')
    try {
      const task = await api<Task>('/api/tasks', 'POST', attempt.current)
      setSaved(task)
      notify(task.id + ' added to Inbox')
      await reload()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="setup">
      <div className="steps" role="group" aria-label="Setup topics">
        {steps.map(([key, label, Icon]) => (
          <button key={key} aria-pressed={step === key} onClick={() => choose(key)}>
            {key === 'task' && (saved || tasks.length > 0) ? <CircleCheck size={19} /> : <Icon size={19} />}
            {label}
            <ChevronRight size={16} />
          </button>
        ))}
      </div>
      <div className="step-details">
        {step === 'task' &&
          (saved || tasks.length > 0 ? (
            <>
              <h2>Your task board is ready</h2>
              <p>
                Open a task to assign it, link a document or add a note. Move it to In progress when work starts.
              </p>
              {saved && (
                <a className="line-link" href={'#/tasks/' + saved.id}>
                  <Check size={17} />
                  {saved.id} · {saved.title}
                </a>
              )}
              <div className="btn-row">
                <a className="btn primary" href="#/tasks">
                  Open tasks
                </a>
                <button className="btn" onClick={() => choose('docs')}>
                  Edit a document
                </button>
              </div>
            </>
          ) : (
            <>
              <h2>Add your first task</h2>
              <p>Give the task a title. Open it in Tasks to add a note, assign it or link a document.</p>
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  void save()
                }}
              >
                <label>
                  Task title
                  <input
                    required
                    maxLength={240}
                    readOnly={busy}
                    placeholder="Review the project brief"
                    value={title}
                    onChange={(e) => {
                      setTitle(e.target.value)
                      setError('')
                    }}
                  />
                </label>
                <button className="btn primary" disabled={busy}>
                  <Plus size={17} />
                  {busy ? 'Saving…' : 'Add to Inbox'}
                </button>
              </form>
              {error && (
                <p role="alert" className="warning">
                  {error}
                </p>
              )}
            </>
          ))}
        {step === 'docs' && (
          <>
            <h2>Update a Markdown file</h2>
            <p>
              Edit <code>{doc?.path || 'docs/index.md'}</code> in your text editor. Save the file and refresh this
              workspace. Add a comment in Discussion or link a task to a heading.
            </p>
            <a className="btn primary" href={doc ? linkTo(doc.path) : '#/docs'}>
              {doc ? 'Open ' + titleOf(doc) : 'Open documents'}
            </a>
          </>
        )}
        {step === 'call' && (
          <>
            <h2>Connect the Discord recorder</h2>
            <p>
              Follow <code>recorder/README.md</code> to set up a bot in a private voice channel. Everyone must
              agree before recording starts. If someone new joins, the bot stops.
            </p>
            <p>After the call, restart the workspace and open Recordings.</p>
            <a className="btn primary" href={guides + 'recorder/README.md'} target="_blank" rel="noreferrer">
              Discord setup <ArrowUpRight size={16} />
            </a>
          </>
        )}
        {step === 'team' && (
          <>
            <h2>Share a hosted workspace</h2>
            <p>
              The local server runs on this computer. Use <code>guides/hosting.md</code> to deploy a private
              workspace and set up GitHub sign-in before inviting teammates.
            </p>
            <div className="btn-row">
              <a className="btn primary" href={guides + 'guides/hosting.md'} target="_blank" rel="noreferrer">
                Hosting guide <ArrowUpRight size={16} />
              </a>
              <a className="btn" href="#/team">
                Try local roles
              </a>
            </div>
          </>
        )}
      </div>
    </section>
  )
}

const stages = {
  inbox: ['Inbox', Inbox],
  todo: ['To do', CircleDashed],
  in_progress: ['In progress', CircleDot],
  done: ['Done', CircleCheck],
} as const

function WorkList() {
  const { tasks, canEdit } = useStudio()
  const plan = catchUp(tasks)
  const inbox = tasks.filter((t) => !t.archived && t.status === 'inbox')
  const work = [...plan.inProgress, ...plan.upNext, ...inbox].slice(0, 6)
  return (
    <section className="home-list">
      <div className="between">
        <h2>Open tasks</h2>
        <a className="subtle-link" href="#/tasks">
          View board
        </a>
      </div>
      {work.map((task) => {
        const [label, Icon] = stages[task.status]
        return (
          <a className="line-link" href={'#/tasks/' + task.id} key={task.id}>
            <Icon size={17} />
            <small>{task.id}</small>
            <strong>{task.title}</strong>
            <small>{label}</small>
            <small>{task.assignee ? '@' + task.assignee : 'Unassigned'}</small>
          </a>
        )
      })}
      {!work.length && <p className="quiet">No open tasks. {canEdit && <a href="#/tasks/new">Add a task</a>}</p>}
    </section>
  )
}

export function ActivityFeed({ limit = 80 }: { limit?: number }) {
  const { activity } = useStudio()
  return activity.length ? (
    <div className="feed">
      {activity.slice(0, limit).map((item) => (
        <a key={item.id} href={item.link.startsWith('#/') ? item.link : undefined}>
          <Avatar name={item.actor} />
          <div>
            <b>{item.actor}</b> {item.action} <strong>{item.subject}</strong>
            <small>{stamp(item.at)}</small>
          </div>
        </a>
      ))}
    </div>
  ) : (
    <div className="quiet">
      <Activity size={22} />
      <span>Task updates and comments will appear here.</span>
    </div>
  )
}

export function Overview({ setup }: { setup: boolean }) {
  const { local, tasks, docs, docsMessage, canEdit, workspace } = useStudio()
  const [firstRun, setFirstRun] = useState(() => local && !tasks.length && !location.hash)
  const guide = setup || firstRun
  const featured = [...docs]
    .sort((a, b) => Number(b.path === 'docs/index.md') - Number(a.path === 'docs/index.md'))
    .slice(0, 5)
  return (
    <div className="home">
      <div className="between home-title">
        <h1>{guide ? 'Set up your workspace' : workspace}</h1>
        {guide ? (
          <button
            className="subtle-link"
            onClick={() => {
              if (setup) location.hash = '#/overview'
              setFirstRun(false)
            }}
          >
            Hide guide
          </button>
        ) : (
          canEdit && (
            <a className="btn primary" href="#/tasks/new">
              <Plus size={17} /> New task
            </a>
          )
        )}
      </div>
      {guide ? <SetupGuide /> : <WorkList />}
      <div className="overview-row">
        <section className="home-list">
          <div className="between">
            <h2>Documents</h2>
            <a className="subtle-link" aria-label="View all documents" href="#/docs">
              View all
            </a>
          </div>
          {featured.map((doc) => (
            <a className="line-link" key={doc.path} href={linkTo(doc.path)}>
              <FileText size={18} />
              <strong>{titleOf(doc)}</strong>
              <small>{doc.path.slice(5)}</small>
            </a>
          ))}
          {!docs.length && (
            <p className="quiet">{docsMessage || 'Save a Markdown file in docs/ to add a document.'}</p>
          )}
        </section>
        <section className="home-list">
          <div className="between">
            <h2>Recent activity</h2>
            <a href="#/activity" className="subtle-link" aria-label="View all activity">
              View all
            </a>
          </div>
          <ActivityFeed limit={4} />
        </section>
      </div>
    </div>
  )
}
