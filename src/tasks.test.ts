import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { database } from '../scripts/database.ts'
import { mcp } from './mcp.ts'
import { catchUp, matchTask, type Match, type Task, type TaskEvent } from './search.ts'
import type { SearchPage } from './search-types.ts'
import { type Env, HttpError, type Member } from './shared.ts'
import { allTasks, createTask, getTask, tasks, updateTask } from './tasks.ts'

const designer: Member = { id: '11', login: 'designer', role: 'contributor' }
const lead: Member = { id: '27', login: 'reviewer', role: 'lead' }
const viewer: Member = { id: '8', login: 'observer', role: 'viewer' }
const origin = 'https://studio.example'
const doc = 'docs/design/branding.md'
const source = [
  '<!-- status: proposed -->',
  '# Branding',
  '',
  '## Print',
  'How the app handles errors.',
  '```md',
  '## Example',
  '```',
  '### Export settings',
  'Checks before printing.',
  '## History',
  'Review the test notes.',
].join('\n')

async function setup(t: TestContext) {
  const DB = database()
  t.after(() => DB.close())
  for (const person of [designer, lead, viewer]) {
    await DB.prepare('INSERT INTO members (id,login,role) VALUES (?,?,?)')
      .bind(person.id, person.login, person.role)
      .run()
  }
  const env: Env = {
    DB,
    REPO: 'example/studio',
    BRANCH: 'main',
    APP_ID: '',
    INSTALLATION_ID: '',
    PRIVATE_KEY: '',
    CLIENT_ID: '',
    CLIENT_SECRET: '',
    OWNER_ID: '',
    ORIGIN: origin,
    LOCAL_DOCS: {
      list: async () => [doc, 'docs/vision.md'],
      read: async (path) => new TextEncoder().encode(path === doc ? source : '# Vision\n\nA shared project.'),
    },
  }
  async function http(member: Member, id = '', patch?: unknown) {
    return tasks(
      new Request(origin + '/api/tasks' + (id ? '/' + id : ''), {
        method: !patch ? 'GET' : id ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      }),
      env,
      member,
    )
  }
  return { env, DB, http }
}

type TaskSummary = Pick<Task, 'id' | 'version'> & { url: string; latestNote: string; match?: Match }
type Page<T> = { items: T[]; nextOffset: number | null }
type ToolResults = {
  create_task:
    | (TaskSummary & { outcome: 'created' | 'replayed' })
    | { outcome: 'duplicate' | 'similar'; candidates: TaskSummary[] }
  update_task: TaskSummary
  get_task: { history: TaskEvent[] }
  list_tasks:
    | { total: number; tasks: TaskSummary[] }
    | { inboxCount: number; oldestInbox: TaskSummary | null; inProgress: TaskSummary[]; upNext: TaskSummary[] }
  search_workspace: SearchPage
  read_documents: {
    source: string
    documents: { path: string; url?: string; status?: string; text?: string; excerpt?: string; error?: string }[]
  }
  read_workspace: {
    me: { login: string; role: Member['role']; canWriteTasks: boolean }
    activity?: Page<{ actor: string; at: string; subject: string; url?: string }>
    team?: Page<Pick<Member, 'login' | 'role'>>
    document?: { path: string; status: string; source: string }
    discussion?: Page<{ actor: string; text: string }>
  }
}

async function connect(t: TestContext, env: Env, member: Member) {
  const client = new Client({ name: 'studio-test', version: '1' })
  const transport = new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
    fetch: async (url, init) => mcp(new Request(url, init), env, member),
  })
  await client.connect(transport)
  t.after(() => client.close())
  async function call<K extends keyof ToolResults>(name: K, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args })
    assert.ok(!result.isError && result.structuredContent, JSON.stringify(result.content))
    return result.structuredContent as ToolResults[K]
  }
  return { client, call }
}

const status = (code: number) => (e: unknown) => e instanceof HttpError && e.status === code

test('Studio responses preserve comments, linked sections, author and assignment across login changes', async (t) => {
  const { env, DB, http } = await setup(t)
  const data = {
    title: 'Check print controls',
    assignee: 'REVIEWER',
    docPath: doc,
    section: 'Print',
    requestId: 'abc',
  }
  const capture = await http(designer, '', data)
  assert.equal(capture.status, 201)
  const created = (await capture.json()) as Task
  assert.equal(created.assignee, 'reviewer')
  assert.equal(created.source, 'designer')
  assert.equal(created.section, 'Print')
  assert.equal(created.id, 'SW-1')
  const changed = await http(lead, created.id, {
    version: 1,
    note: 'Check the PDF export.',
    status: 'in_progress',
  })
  assert.equal(((await changed.json()) as Task).version, 2)
  const replay = await http(designer, '', data)
  assert.equal(replay.status, 200)
  assert.equal(((await replay.json()) as Task).id, created.id)
  await DB.prepare("UPDATE members SET login='producer' WHERE id='27'").run()
  const details = (await (await http(viewer, created.id)).json()) as Task
  assert.equal(details.assignee, 'producer')
  assert.deepEqual(
    details.history?.map((e) => e.source),
    ['reviewer', 'designer'],
  )
  assert.deepEqual(details.notes, ['Check the PDF export.'])
  await DB.prepare("DELETE FROM members WHERE id='27'").run()
  assert.equal((await getTask(env, created.id)).assignee, '')
  const noDoc = await updateTask(env, designer, created.id, { version: 2, docPath: '' })
  assert.equal(noDoc.section, '')
  assert.deepEqual(
    (await DB.prepare('SELECT link FROM activity ORDER BY id').all()).results.map((r) => r.link),
    ['#/tasks/SW-1', '#/tasks/SW-1', '#/tasks/SW-1'],
  )
})

test('publication links, blind edits, unknown assignees, invalid payloads and viewers are checked before writing', async (t) => {
  const { http, env } = await setup(t)
  for (const bad of [
    { title: '   ' },
    { title: 'X', section: 'Print' },
    { title: 'X', docPath: 'docs/../secret.md' },
    { title: 'X', docPath: 'docs/bad\x1fpath.md' },
    { title: 'X', source: 'owner' },
    { title: 'X', assignee: 'former' },
    { title: 'X', status: 'closed' },
  ]) {
    await assert.rejects(http(designer, '', bad), status(400))
  }
  await assert.rejects(http(viewer, '', { title: 'Comment' }), status(403))
  await assert.rejects(http(viewer, 'SW-1', { title: 'Comment', version: 1 }), status(403))
  assert.deepEqual(await allTasks(env), [])
  await http(designer, '', { title: 'Read branding design' })
  await assert.rejects(http(designer, 'SW-1', { note: 'New' }), status(400))
  await assert.rejects(http(designer, 'SW-1', { version: 1 }), status(400))
  await assert.rejects(http(designer, 'SW-1', { version: 1, assignee: 'former' }), status(400))
  await assert.rejects(http(viewer, 'SW-2'), status(404))
})

test('racing writes produce a single history and audit entry with no lost updates', async (t) => {
  const { env, DB, http } = await setup(t)
  const capture = { title: 'Check color selection', requestId: 'preview-1' }
  const results = await Promise.all(Array.from({ length: 6 }, () => createTask(env, designer, capture)))
  assert.equal(results.filter((r) => r.outcome === 'created').length, 1)
  assert.equal(results.filter((r) => r.outcome === 'replayed').length, 5)
  await assert.rejects(http(designer, '', { ...capture, title: 'Different' }), status(409))
  const race = await Promise.allSettled(
    [designer, lead].map((member) =>
      updateTask(env, member, 'SW-1', { note: 'Private preview', version: 1, status: 'done' }),
    ),
  )
  assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal(race.filter((r) => r.status === 'rejected' && status(409)(r.reason)).length, 1)
  assert.equal((await getTask(env, 'SW-1')).history?.length, 2)
  assert.equal((await DB.prepare('SELECT * FROM activity').all()).results.length, 2)
  const duplicate = await http(lead, '', capture)
  assert.equal(duplicate.status, 409)
  assert.partialDeepStrictEqual(await duplicate.json(), { outcome: 'duplicate' })
  const similar = await http(designer, '', { title: 'Color selection check' })
  assert.partialDeepStrictEqual(await similar.json(), { outcome: 'similar' })
  await DB.exec(
    "CREATE TRIGGER blockHistory BEFORE INSERT ON task_history BEGIN SELECT RAISE(ABORT, 'full'); END;",
  )
  await assert.rejects(http(designer, 'SW-1', { note: 'Unsaved', version: 2 }), /full/)
  assert.equal((await getTask(env, 'SW-1')).version, 2)
  assert.equal((await DB.prepare('SELECT * FROM activity').all()).results.length, 2)
})

test('board search combines hidden notes across fields and exact IDs stay exact', async (t) => {
  const { http, env } = await setup(t)
  await http(designer, '', { title: 'Print a poster', area: 'Color', docPath: doc, section: 'Print' })
  await http(designer, 'SW-1', { version: 1, note: '✨'.repeat(180) + 'Export resets Café selection' })
  await http(designer, 'SW-1', { version: 2, note: 'Another note' })
  const [task] = await allTasks(env)
  assert.equal(matchTask(task, 'sw-1')?.field, 'id')
  assert.equal(matchTask({ ...task, id: 'SW-11' }, 'sw-1'), null)
  const hit = matchTask(task, 'Cafe\u0301 EXPORT print print color')
  assert.equal(hit?.field, 'note')
  assert.ok(hit?.excerpt.isWellFormed())
  assert.match(hit!.excerpt, /Export/)
  assert.equal(catchUp([task]).oldestInbox?.id, task.id)
})

test('official MCP HTTP client shares task history, permissions, archive and duplicates with Studio', async (t) => {
  const { env, http } = await setup(t)
  const { call, client } = await connect(t, env, lead)
  const readOnly = await connect(t, env, viewer)
  assert.deepEqual((await readOnly.client.listTools()).tools.map((tool) => tool.name).sort(), [
    'get_task',
    'list_tasks',
    'read_documents',
    'read_workspace',
    'search_workspace',
  ])
  assert.deepEqual(
    (await client.listTools()).tools
      .filter((tool) => !tool.annotations?.readOnlyHint)
      .map((tool) => tool.name)
      .sort(),
    ['create_task', 'update_task'],
  )
  assert.equal(
    (await readOnly.client.callTool({ name: 'create_task', arguments: { title: 'Denied' } })).isError,
    true,
  )
  const data = { title: 'Printing feedback', type: 'bug', assignee: 'designer', docPath: doc, requestId: 'mcp-1' }
  const first = await call('create_task', data)
  assert.equal(first.outcome, 'created')
  assert.equal(first.url, origin + '/#/tasks/SW-1')
  assert.equal((await call('create_task', data)).outcome, 'replayed')
  const duplicate = await call('create_task', { title: data.title })
  assert.equal(duplicate.outcome, 'duplicate')
  assert.equal(duplicate.candidates[0].id, first.id)
  await call('create_task', { title: data.title, allowDuplicate: true })
  await http(designer, first.id, { version: first.version, note: 'Test Layout', status: 'in_progress' })
  const result = await call('list_tasks', { query: 'Layout printing', docPath: doc, assignee: 'DESIGNER' })
  assert.ok('tasks' in result)
  assert.equal(result.total, 1)
  assert.equal(result.tasks[0].match?.field, 'note')
  assert.equal(result.tasks[0].latestNote, 'Test Layout')
  const stale = await client.callTool({
    name: 'update_task',
    arguments: { id: first.id, version: 1, status: 'done' },
  })
  assert.equal(stale.isError, true)
  const done = await call('update_task', { id: first.id, version: 2, status: 'done', note: 'Verified.' })
  await call('update_task', { id: first.id, version: done.version, archived: true })
  assert.partialDeepStrictEqual(await readOnly.call('list_tasks', { archived: true }), { total: 1 })
  const details = await readOnly.call('get_task', { id: first.id })
  assert.deepEqual(
    details.history.map((e) => e.source),
    ['reviewer', 'reviewer', 'designer', 'reviewer'],
  )
  assert.deepEqual(((await (await http(viewer, first.id)).json()) as Task).notes, ['Verified.', 'Test Layout'])
  assert.partialDeepStrictEqual(await call('list_tasks', { openOnly: true }), { total: 1 })
})

test('MCP workspace search links to both document sections and task notes with read-only grants', async (t) => {
  const { env, http } = await setup(t)
  await http(designer, '', { title: 'Editor controls' })
  await http(lead, 'SW-1', { version: 1, note: 'Check how the app handles errors.' })
  const { client, call } = await connect(t, env, viewer)
  const tool = (await client.listTools()).tools.find(({ name }) => name === 'search_workspace')
  assert.equal(tool?.annotations?.readOnlyHint, true)
  const query = '"app handles"'
  const first = await call('search_workspace', { query, limit: 1 })
  assert.equal(first.results.length, 1)
  assert.equal(first.nextOffset, 1)
  const second = await call('search_workspace', { query, limit: 1, offset: first.nextOffset })
  const hits = [...first.results, ...second.results]
  assert.equal(second.nextOffset, null)
  assert.deepEqual(hits.map((hit) => hit.source).sort(), ['documents', 'tasks'])
  const document = hits.find((hit) => hit.source === 'documents')
  assert.equal(document?.url, origin + '/#/docs/' + doc + '?section=Print')
  assert.equal(hits.find((hit) => hit.source === 'tasks')?.url, origin + '/#/tasks/SW-1')
  const filtered = await call('search_workspace', { query: 'handl', sources: ['tasks'] })
  assert.equal(filtered.results.length, 1)
  assert.equal(filtered.results[0].id, 'SW-1')
  for (const args of [
    { query: '' },
    { query: 'x'.repeat(181) },
    { query, sources: ['sessions'] },
    { query, speaker: 'Morgan' },
  ]) {
    const result = await client.callTool({ name: 'search_workspace', arguments: args })
    assert.equal(result.isError, true)
  }
})

test('priority sorting and catch-up consider all matching tasks before paging', async (t) => {
  const { env, http } = await setup(t)
  const { call } = await connect(t, env, designer)
  await http(designer, '', { title: 'Highest priority', status: 'todo', priority: 'high' })
  await http(designer, '', { title: 'Current', status: 'in_progress' })
  await http(designer, 'SW-2', { version: 1, note: 'A'.repeat(318) + '✨'.repeat(150) })
  await http(designer, '', { title: 'New thought' })
  for (let i = 0; i < 31; i++) {
    await http(designer, '', { title: 'Older ' + i, status: 'todo', priority: 'low' })
  }
  const sorted = await call('list_tasks', { sort: 'priority', limit: 1 })
  assert.ok('tasks' in sorted)
  assert.equal(sorted.tasks[0].id, 'SW-1')
  const plan = await call('list_tasks', { catchUp: true, offset: 6, limit: 1 })
  assert.ok('inboxCount' in plan)
  assert.equal(plan.inboxCount, 1)
  assert.equal(plan.oldestInbox, null)
  assert.equal(plan.inProgress[0].latestNote.length, 320)
  assert.deepEqual(
    plan.upNext.map((x) => x.id),
    ['SW-1', 'SW-4', 'SW-5'],
  )
})

test('MCP lists, searches and reads multiple document sections in one call, marked as local drafts', async (t) => {
  const { env } = await setup(t)
  const { call } = await connect(t, env, viewer)
  const all = await call('read_documents')
  assert.equal(all.documents.length, 2)
  assert.equal(all.documents[0].status, 'proposed')
  assert.equal(all.documents[0].text, undefined)
  const search = await call('read_documents', { query: 'print handles' })
  assert.equal(search.documents.length, 1)
  assert.ok(search.documents[0].excerpt)
  assert.match(search.documents[0].excerpt, /app handles/)
  const result = await call('read_documents', {
    selections: [{ path: doc, section: 'Print' }, { path: 'docs/vision.md' }, { path: '../private' }],
  })
  assert.match(result.source, /unpublished/)
  assert.ok(result.documents[0].text && result.documents[1].text && result.documents[2].error)
  assert.match(result.documents[0].text, /Checks before printing/)
  assert.doesNotMatch(result.documents[0].text, /History/)
  assert.match(result.documents[1].text, /shared project/)
  assert.match(result.documents[2].error, /Unknown document/)
  await assert.rejects(
    mcp(
      new Request(origin + '/mcp', { method: 'POST', headers: { Origin: 'https://untrusted.example' } }),
      env,
      designer,
    ),
    status(403),
  )
})

test('workspace tools keep document discussions separate from team and activity summaries', async (t) => {
  const { env, DB, http } = await setup(t)
  // A read-only assistant may belong to a lead.
  const { call, client } = await connect(t, env, { ...lead, role: 'viewer' })
  const tool = (await client.listTools()).tools.find((tool) => tool.name === 'read_workspace')
  assert.ok(tool)
  assert.doesNotMatch(JSON.stringify(tool), /reviews|proposalId|includeDraft/i)
  const id = crypto.randomUUID()
  await DB.prepare(
    "INSERT INTO activity(actor,action,subject,link,at) VALUES ('designer','commented on','Print',?,'2026-01-01')",
  )
    .bind('')
    .run()
  await http(designer, '', { title: 'Check print' })
  for (const [thread, comment] of [
    [doc, 'Long note' + '✨'.repeat(490)],
    [doc, 'Shared decision'],
    ['review/' + id, 'Requested revision'],
  ]) {
    await DB.prepare('INSERT INTO comments(thread,actor,text,at) VALUES (?,?,?,?)')
      .bind(thread, lead.login, comment, new Date().toISOString())
      .run()
  }
  const overview = await call('read_workspace', { limit: 1 })
  assert.deepEqual(overview.me, { login: lead.login, role: lead.role, canWriteTasks: false })
  assert.deepEqual(Object.keys(overview).sort(), ['activity', 'me', 'team'])
  assert.ok(overview.activity && overview.team)
  assert.equal(overview.activity.items[0].actor, designer.login)
  assert.equal(overview.activity.items[0].url, origin + '/#/tasks/SW-1')
  assert.ok(Date.parse(overview.activity.items[0].at))
  assert.equal(overview.activity.nextOffset, 1)
  assert.equal(overview.team.nextOffset, 1)
  assert.doesNotMatch(JSON.stringify(overview), /epoch|Requested revision|Shared decision/)
  const legacy = await call('read_workspace', { view: 'activity', offset: overview.activity.nextOffset })
  assert.ok(legacy.activity)
  assert.equal(legacy.activity.items[0].subject, 'Print')
  assert.equal(legacy.activity.items[0].url, undefined)
  const roster = await call('read_workspace', { view: 'team', offset: overview.team.nextOffset })
  assert.ok(roster.team)
  assert.equal(roster.activity, undefined)
  assert.deepEqual(roster.team.items, [
    { login: 'observer', role: 'viewer' },
    { login: 'reviewer', role: 'lead' },
  ])
  const empty = await call('read_workspace', { view: 'activity', since: '2999-01-01' })
  assert.deepEqual(empty.activity?.items, [])
  const comments = await call('read_workspace', { docPath: doc })
  assert.ok(comments.discussion && comments.document)
  assert.equal(comments.discussion.items[0].text, 'Shared decision')
  assert.equal(comments.discussion.items[0].actor, lead.login)
  assert.equal(comments.discussion.items.length, 2)
  assert.ok(comments.discussion.items[1].text.length <= 480)
  assert.ok(comments.discussion.items[1].text.isWellFormed())
  assert.equal(comments.document.status, 'proposed')
  assert.match(comments.document.source, /unpublished/)
  assert.equal(comments.discussion.nextOffset, null)
  for (const args of [
    { view: 'reviews' },
    { includeDraft: true },
    { proposalId: id },
    { docPath: 'review/' + id },
    { view: 'team', docPath: doc },
    { since: '2026-01-01', docPath: doc },
    { since: '2026-01-01', view: 'team' },
    { docPath: '../secret.md' },
    { limit: 100 },
  ]) {
    const result = await client.callTool({ name: 'read_workspace', arguments: args })
    assert.equal(result.isError, true)
  }
})
