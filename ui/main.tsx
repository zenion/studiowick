import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Activity as Pulse,
  AudioLines,
  BookOpen,
  Boxes,
  ChevronRight,
  BookMarked,
  GitBranch,
  LayoutDashboard,
  ListChecks,
  LogOut,
  Menu,
  Plus,
  Search,
  Users,
  X,
  Github,
  RefreshCw,
} from 'lucide-react'
import {
  Context,
  useStudio,
  api,
  errorText,
  Avatar,
  Modal,
  stamp,
  titleOf,
  linkTo,
  type Person,
  type Studio,
} from './context.tsx'
import { Overview, ActivityFeed } from './Overview.tsx'
import { isSessionLink } from '../src/session-types.ts'
import { Library, Reader } from './Documents.tsx'
import { documentReader, emptyCollection, type CollectionResponse } from './collection.ts'
import { documentSections, type DocSection } from './sections.ts'
import Tasks from './Tasks.tsx'
import Sessions from './Sessions.tsx'
import { SearchDialog } from './WorkspaceSearch.tsx'
import '@fontsource-variable/public-sans/index.css'
import './studio.css'
import mark from './mark.svg' with { type: 'file' }

const navigationLinks = [
  ['overview', 'Overview', LayoutDashboard],
  ['tasks', 'Tasks', ListChecks],
  ['docs', 'Documents', BookOpen],
  ['sessions', 'Recordings', AudioLines],
  ['team', 'Team', Users],
  ['activity', 'Activity', Pulse],
] as const
const parse = () => {
  const [part, q] = (location.hash.slice(2) || 'overview').split('?')
  const [page, ...path] = part.split('/')
  let id: string
  try {
    id = decodeURIComponent(path.join('/'))
  } catch {
    id = ''
  }
  const query = new URLSearchParams(q)
  return { page, id, query }
}

function DocumentBranch({
  title,
  href,
  current,
  selected,
  children,
}: {
  title: string
  href?: string
  current: boolean
  selected?: string
  children: ReactNode
}) {
  const id = useId()
  const [open, setOpen] = useState(selected !== undefined)
  useEffect(() => {
    if (selected !== undefined) setOpen(true)
  }, [selected])
  const toggle = () => setOpen(!open)
  return (
    <div className="doc-branch">
      <div className={'branch-row' + (selected !== undefined ? ' selected' : '')}>
        {href ? (
          <a href={href} aria-current={current ? 'page' : undefined} onClick={() => setOpen(true)}>
            {href === '#/docs' && <BookOpen size={18} />}
            {title}
          </a>
        ) : (
          <button aria-expanded={open} aria-controls={id} onClick={toggle}>
            {title}
          </button>
        )}
        <button
          className="disclosure"
          aria-label={(open ? 'Collapse ' : 'Expand ') + title}
          aria-expanded={open}
          aria-controls={id}
          onClick={toggle}
        >
          <ChevronRight size={15} />
        </button>
      </div>
      <div className="branch-children" id={id} hidden={!open}>
        {children}
      </div>
    </div>
  )
}

function DocumentNavigation({ path, sections }: { path?: string; sections: DocSection[] }) {
  return (
    <DocumentBranch title="Documents" href="#/docs" current={path === ''} selected={path}>
      {sections.map(({ folder, title, index, pages }) => {
        if (!index && !pages.length) return null
        const current = !!index && path === index.path
        const selected = current || pages.some((d) => d.path === path)
        return (
          <DocumentBranch
            key={folder}
            title={title}
            href={index && linkTo(index.path)}
            current={current}
            selected={selected ? path : undefined}
          >
            {pages.map((d) => (
              <a href={linkTo(d.path)} key={d.path} aria-current={path === d.path ? 'page' : undefined}>
                {titleOf(d)}
              </a>
            ))}
          </DocumentBranch>
        )
      })}
    </DocumentBranch>
  )
}
function Brand({ name = 'Studiowick' }: { name?: string }) {
  return (
    <span className="brand">
      <img src={mark} alt="" />
      <span title={name}>{name}</span>
    </span>
  )
}
function Login() {
  const next = '/' + location.hash
  return (
    <main className="login">
      <div>
        <Brand />
        <h1>Sign in to the workspace</h1>
        <p>Use the GitHub account your team invited.</p>
        {location.search.includes('denied') && (
          <p className="warning">Ask the workspace owner to grant access to your GitHub account.</p>
        )}
        <a
          className="btn primary"
          href={isSessionLink(next) ? '/auth/github?next=' + encodeURIComponent(next) : '/auth/github'}
        >
          <Github size={18} />
          Continue with GitHub
        </a>
      </div>
    </main>
  )
}

function Team() {
  const { members, me, isPrimary, local, reload, notify } = useStudio()
  const [login, setLogin] = useState(''),
    [role, setRole] = useState('contributor')
  const [busy, setBusy] = useState(false)
  async function update(method: 'POST' | 'PATCH' | 'DELETE', data: Record<string, string>) {
    setBusy(true)
    try {
      await api('/api/team', method, data)
      setLogin('')
      await reload()
      notify('Team updated')
    } catch (e) {
      notify(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  const owner = me.role === 'owner'
  const manageOwners = owner && isPrimary && !local
  function changeRole(person: Studio['me'], next: string) {
    if (next === person.role) return
    if (next === 'owner' || person.role === 'owner') {
      if (!manageOwners || person.id === me.id) return
      const question =
        next === 'owner'
          ? 'Make @' +
            person.login +
            ' a workspace owner? They can manage members, control the recorder and permanently delete shared sessions.'
          : 'Change @' + person.login + ' from owner to ' + next + '? They will lose owner access.'
      if (!confirm(question + ' They will need to sign in again and reconnect any linked assistants.')) return
    }
    void update('PATCH', { id: person.id, role: next })
  }
  const options = (
    <>
      <option value="viewer">Viewer</option>
      <option value="contributor">Contributor</option>
      <option value="lead">Lead</option>
    </>
  )
  return (
    <div className="narrow">
      <h1>Team</h1>
      <p className="subtitle">
        {local
          ? 'Add test members to try assignments. This local workspace runs on your computer.'
          : 'Only GitHub accounts on this list have access.'}
      </p>
      {owner && (
        <form
          className="box invite"
          onSubmit={(e) => {
            e.preventDefault()
            update('POST', { login: login.trim().replace(/^@/, ''), role })
          }}
        >
          <label>
            {local ? 'Test username' : 'GitHub username'}
            <input value={login} required onChange={(e) => setLogin(e.target.value)} placeholder="Username" />
          </label>
          <label>
            Access
            <select value={role} onChange={(e) => setRole(e.target.value)}>
              {options}
            </select>
          </label>
          <button className="btn primary" disabled={busy}>
            <Plus size={16} />
            {local ? 'Add test member' : 'Grant access'}
          </button>
        </form>
      )}
      <section className="box block">
        <div className="between">
          <h2>Members · {members.length}</h2>
          {!local && (
            <button
              className="subtle-link"
              onClick={() =>
                navigator.clipboard.writeText(location.origin).then(
                  () => notify('Workspace link copied'),
                  () => notify(location.origin),
                )
              }
            >
              Copy workspace link
            </button>
          )}
        </div>
        {members.map((m) => (
          <div className="member" key={m.id}>
            <Avatar name={m.login} />
            <strong>@{m.login}</strong>
            {m.id === me.id && <small>You</small>}
            <span className="push" />
            {owner && m.id !== me.id && (m.role !== 'owner' || manageOwners) ? (
              <>
                <select
                  disabled={busy}
                  aria-label={'Role for ' + m.login}
                  value={m.role}
                  onChange={(e) => changeRole(m, e.target.value)}
                >
                  {options}
                  {manageOwners && <option value="owner">Owner</option>}
                </select>
                {m.role !== 'owner' && (
                  <button
                    className="icon-btn"
                    title="Revoke access"
                    aria-label={'Revoke ' + m.login}
                    disabled={busy}
                    onClick={() => {
                      if (
                        confirm(
                          local
                            ? 'Remove @' + m.login + '?'
                            : 'Revoke access for @' +
                                m.login +
                                ', including active sessions and assistant connections?',
                        )
                      )
                        update('DELETE', { id: m.id })
                    }}
                  >
                    <X size={18} />
                  </button>
                )}
              </>
            ) : (
              <span className="tag">{m.role}</span>
            )}
          </div>
        ))}
      </section>
      <div className="block prose">
        <h2>Access levels</h2>
        <p>
          Everyone can read documents and tasks. Contributors and leads can also comment and manage tasks. Owners
          manage team access, control the recorder and can permanently delete recordings. Only the primary owner
          can promote or demote other owners. Edit documents in the repository.
        </p>
      </div>
    </div>
  )
}
function Connect({ close, designSessions }: { close: () => void; designSessions: boolean }) {
  const { notify, canEdit } = useStudio()
  const endpoint = location.origin + '/mcp'
  const command = `codex mcp add studiowick --url ${endpoint} --oauth-resource ${endpoint} --oauth-client-registration dcr`
  return (
    <Modal title="Use in chat" close={close}>
      <div className="connect">
        <div className="between">
          <h2>Use in chat</h2>
          <button className="icon-btn" onClick={close} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <p>
          Run this command once and sign in with GitHub. Select Stay connected for up to 30 days of access.
          {canEdit && ' To let Codex manage tasks, allow task changes when prompted.'}
        </p>
        <pre>{command}</pre>
        <button
          className="btn"
          onClick={() =>
            navigator.clipboard.writeText(command).then(
              () => {
                close()
                notify('Codex command copied')
              },
              () => alert('Select the command above to copy it.'),
            )
          }
        >
          Copy command
        </button>
        <p>For a compatible ChatGPT workspace, add a custom MCP server using OAuth.</p>
        <pre>{endpoint}</pre>
        {designSessions && (
          <p>
            Grant recording access separately to share transcripts, summaries and your review notes with the
            assistant.
          </p>
        )}
        <h3>Try asking</h3>
        <p>Which tasks are in progress? Show the owner and latest note for each.</p>
        {designSessions && <p>When did we discuss the launch date? Link to the timestamps.</p>}
      </div>
    </Modal>
  )
}
type Snapshot = Pick<Studio, 'tasks' | 'members' | 'activity' | 'isPrimary'>
type Session = {
  me: Person | null
  local: boolean
  repo: string
  designSessions?: boolean
  workspace: string
  branch: string
}
function App() {
  const [place, go] = useState(parse),
    [session, setSession] = useState<Session>()
  const [data, setData] = useState<Snapshot>(),
    [error, setError] = useState(''),
    [collection, setCollection] = useState(emptyCollection)
  const [menu, setMenu] = useState(false),
    [popup, pop] = useState(''),
    [notice, message] = useState('')
  const workspace = useRef<AbortController | null>(null),
    reader = useRef<ReturnType<typeof documentReader> | null>(null),
    toast = useRef(0)
  const { page, id, query } = place
  const notify = useCallback((msg: string) => {
    window.clearTimeout(toast.current)
    message(msg)
    toast.current = window.setTimeout(() => message(''), 4800)
  }, [])
  const clearUser = useCallback(() => {
    reader.current?.close()
    reader.current = null
    setCollection(emptyCollection)
    setData(undefined)
    setError('')
    setMenu(false)
    pop('')
    message('')
  }, [])
  const refresh = useCallback(
    async (checkDocs = true) => {
      workspace.current?.abort()
      const request = new AbortController()
      workspace.current = request
      const get = <T,>(url: string) => api<T>(url, 'GET', undefined, request.signal)
      try {
        const newSession = await get<Session>('/api/session')
        if (request.signal.aborted) return
        setSession(newSession)
        if (reader.current?.id !== newSession.me?.id) clearUser()
        if (!newSession.me) return
        if (!reader.current) {
          reader.current = documentReader(
            newSession.me.id,
            newSession.local,
            (url, signal) => api<CollectionResponse>(url, 'GET', undefined, signal),
            setCollection,
          )
          checkDocs = true
        }
        if (checkDocs) void reader.current.refresh()
        const [members, tasks, activity] = await Promise.all([
          get<Pick<Studio, 'members' | 'isPrimary'>>('/api/team'),
          get<Pick<Studio, 'tasks'>>('/api/tasks'),
          get<Pick<Studio, 'activity'>>('/api/activity'),
        ])
        if (request.signal.aborted) return
        setError('')
        setData({
          members: members.members,
          isPrimary: members.isPrimary,
          tasks: tasks.tasks,
          activity: activity.activity,
        })
      } catch (e) {
        if (!request.signal.aborted) setError(errorText(e))
      } finally {
        if (workspace.current === request) workspace.current = null
      }
    },
    [clearUser],
  )
  useEffect(() => {
    const nav = () => {
      go(parse())
      setMenu(false)
      pop('')
      window.scrollTo(0, 0)
    }
    const keys = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && !document.querySelector('dialog[open]')) {
        e.preventDefault()
        pop('search')
      }
      if (e.key === 'Escape') setMenu(false)
    }
    const reset = () => {
      workspace.current?.abort()
      clearUser()
      setSession({ me: null, local: false, repo: '', workspace: '', branch: '' })
    }
    const poll = () => {
      if (!document.hidden && !workspace.current) refresh()
    }
    window.addEventListener('hashchange', nav)
    window.addEventListener('keydown', keys)
    window.addEventListener('signed-out', reset)
    window.addEventListener('focus', poll)
    const timer = setInterval(poll, 12000)
    refresh()
    return () => {
      workspace.current?.abort()
      reader.current?.close()
      reader.current = null
      window.clearInterval(timer)
      window.clearTimeout(toast.current)
      window.removeEventListener('hashchange', nav)
      window.removeEventListener('keydown', keys)
      window.removeEventListener('signed-out', reset)
      window.removeEventListener('focus', poll)
    }
  }, [clearUser, refresh])
  useEffect(() => {
    if (!menu) return
    const media = matchMedia('(max-width: 940px)')
    const reset = () => setMenu(false)
    media.addEventListener('change', reset)
    document.querySelector<HTMLElement>('.sidebar .brand-row')?.focus()
    return () => {
      media.removeEventListener('change', reset)
      document.querySelector<HTMLElement>('.open-menu')?.focus()
    }
  }, [menu])
  const path = page === 'docs' ? id : ''
  const { docs, revision, error: docError, refreshing, checkedAt } = collection
  const docsMessage = revision ? '' : docError ? 'Documents unavailable' : 'Loading documents…'
  const sections = documentSections(docs)
  const currentDoc = docs.find((d) => d.path === path)
  const parent = currentDoc && sections.find((s) => s.pages.includes(currentDoc))?.index
  const label =
    navigationLinks.find(([key]) => key === page)?.[1] || (page === 'setup' ? 'Setup guide' : 'Overview')
  useEffect(() => {
    document.title =
      (currentDoc ? titleOf(currentDoc) + ' · ' : '') + label + ' · ' + (session?.workspace || 'Studiowick')
  }, [label, currentDoc, session?.workspace])
  if (session && !session.me) return <Login />
  if (!data || !session?.me)
    return (
      <main className="loader">
        <Brand />
        {error ? (
          <>
            <p>{error}</p>
            <button className="btn" onClick={() => refresh()}>
              Reconnect
            </button>
          </>
        ) : (
          <p>Loading workspace…</p>
        )}
      </main>
    )
  const { me, local, repo } = session
  const ctx: Studio = {
    ...data,
    me,
    repo,
    workspace: session.workspace,
    branch: session.branch,
    local,
    canEdit: me.role !== 'viewer',
    docs,
    docsMessage,
    notify,
    reload: () => refresh(false),
  }
  const close = () => pop('')
  const count = data.tasks.filter((t) => !t.archived && t.status !== 'done').length
  const revisionLabel = docError
    ? 'Docs offline'
    : refreshing
      ? 'Checking docs…'
      : !revision
        ? 'Loading docs…'
        : local
          ? 'Local files'
          : session.branch + ' · ' + revision.slice(0, 7)
  const overlays = (
    <>
      {popup === 'search' ? (
        <SearchDialog
          key={String(!!session.designSessions)}
          designSessions={!!session.designSessions}
          close={close}
        />
      ) : popup === 'connect' ? (
        <Connect designSessions={!!session.designSessions} close={close} />
      ) : null}
      {notice && (
        <div role="status" className="toast">
          {notice}
        </div>
      )}
    </>
  )
  return (
    <Context.Provider value={ctx}>
      {menu && <button className="veil" aria-label="Close navigation" onClick={() => setMenu(false)} />}
      <aside aria-label="Workspace sidebar" className={'sidebar' + (menu ? ' expanded' : '')}>
        <a href="#/overview" className="brand-row" onClick={() => setMenu(false)}>
          <Brand name={session.workspace} />
        </a>
        <nav
          aria-label="Main navigation"
          onClick={(event) => {
            if ((event.target as Element).closest('a')) setMenu(false)
          }}
        >
          <div className="nav-group">
            {navigationLinks
              .filter(([key]) => key !== 'sessions' || session.designSessions)
              .map(([key, title, Icon]) =>
                key === 'docs' ? (
                  <DocumentNavigation
                    key={page === 'docs' ? 'reading' : 'browsing'}
                    path={page === 'docs' ? path : undefined}
                    sections={sections}
                  />
                ) : (
                  <a key={key} aria-current={key === page ? 'page' : undefined} href={'#/' + key}>
                    <Icon size={18} />
                    {title}
                    {key === 'tasks' && count > 0 && <small>{count}</small>}
                  </a>
                ),
              )}
          </div>
        </nav>
        <div className="aside-bottom">
          {local ? (
            <a href="#/setup" onClick={() => setMenu(false)} aria-current={page === 'setup' ? 'page' : undefined}>
              <BookMarked size={17} />
              Setup guide
            </a>
          ) : (
            <button
              onClick={() => {
                setMenu(false)
                pop('connect')
              }}
            >
              <Boxes size={17} />
              Use in chat
            </button>
          )}
        </div>
        <div className="profile">
          <Avatar name={local ? 'Local' : me.login} />
          <div>
            <strong>{local ? 'Local owner' : me.login}</strong>
            <small>{local ? 'This computer' : me.role}</small>
          </div>
          {!local && (
            <button
              title="Sign out"
              onClick={async () => {
                await api('/auth/logout', 'POST')
                location.assign('/')
              }}
            >
              <LogOut size={16} />
            </button>
          )}
        </div>
      </aside>
      <div className="shell" inert={menu}>
        <header className="topbar">
          <button
            className="open-menu icon-btn"
            onClick={() => setMenu(true)}
            aria-expanded={menu}
            aria-label="Navigation"
          >
            <Menu />
          </button>
          <nav className="breadcrumbs" aria-label="Breadcrumb">
            <a href="#/overview" className="crumb">
              {session.workspace}
            </a>
            <ChevronRight className="crumb" size={15} />
            {currentDoc ? (
              <>
                <a className="doc-crumb" href="#/docs">
                  Documents
                </a>
                <ChevronRight className="doc-crumb" size={15} />
                {parent && (
                  <>
                    <a className="doc-crumb" href={linkTo(parent.path)}>
                      {titleOf(parent)}
                    </a>
                    <ChevronRight className="doc-crumb" size={15} />
                  </>
                )}
                <span aria-current="page">{titleOf(currentDoc)}</span>
              </>
            ) : (
              <span>{label}</span>
            )}
          </nav>
          <span className="push" />
          <button
            className="find"
            onClick={() => pop('search')}
            title="Search workspace"
            aria-keyshortcuts="Control+K Meta+K"
          >
            <Search size={16} />
            <span>Search workspace</span>
            <kbd>Ctrl K</kbd>
          </button>
          <button
            className="revision"
            title={
              checkedAt ? 'Refresh workspace · Documents last checked ' + stamp(checkedAt) : 'Refresh workspace'
            }
            onClick={() => refresh()}
          >
            <GitBranch size={15} />
            <span>{revisionLabel}</span>
            <RefreshCw size={13} />
          </button>
        </header>
        <main className="page">
          {(error || docError) && (
            <div role="alert" className="warning">
              {error || docError} {revision && 'Displayed information may be out of date.'}{' '}
              <button onClick={() => refresh()}>Retry</button>
            </div>
          )}
          {page === 'tasks' ? (
            <Tasks id={id} query={query} />
          ) : page === 'sessions' && session.designSessions ? (
            <Sessions key={id} id={id} query={query} />
          ) : page === 'team' ? (
            <Team />
          ) : page === 'activity' ? (
            <div className="narrow">
              <h1>Activity</h1>
              <div className="block box">
                <ActivityFeed />
              </div>
            </div>
          ) : page === 'docs' && docsMessage ? (
            <p className="quiet" role="status">
              <BookOpen size={18} /> {docsMessage}
            </p>
          ) : page === 'docs' && !id ? (
            <Library revision={revision} />
          ) : page === 'docs' ? (
            <Reader key={path} path={path} section={query.get('section') || ''} />
          ) : (
            <Overview key={page} setup={local && page === 'setup'} />
          )}
        </main>
      </div>
      {overlays}
    </Context.Provider>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
