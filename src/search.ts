// The board and MCP use the same search and prioritization rules.
export type TaskEvent = {
  at: string
  source: string
  changes: Record<string, { from: string | boolean | null; to: string | boolean }>
  note: string
}

export type Task = {
  id: string
  title: string
  description: string
  type: 'bug' | 'feature' | 'task' | 'idea'
  status: 'inbox' | 'todo' | 'in_progress' | 'done'
  area: string
  priority: 'high' | 'medium' | 'low' | 'none'
  assignee: string
  docPath: string
  section: string
  source: string
  archived: boolean
  version: number
  createdAt: string
  updatedAt: string
  notes: string[]
  history?: TaskEvent[]
}

function excerpt(text: string, index: number) {
  const start = Math.min(Math.max(0, index - 45), Math.max(0, text.length - 156))
  const end = start + 156
  const part = text.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '')
  return (start ? '…' : '') + part.trim() + (end < text.length ? '…' : '')
}

export type Match = { field: string; excerpt: string }

export function matchTask(task: Task, query: string): Match | null {
  const needle = query.trim().normalize().toLowerCase()
  if (!needle) return null
  if (/^sw-\d+$/.test(needle)) {
    return task.id.toLowerCase() === needle ? { field: 'id', excerpt: task.id } : null
  }

  // Terms may span different fields and older comments. Prefer the hidden
  // context (a note or description) when several fields match equally well.
  const words = [...new Set(needle.split(/\s+/))]
  const found = new Set<string>()
  let best: Match | null = null
  let score = 0
  function consider(field: string, value: string) {
    if (!value) return
    const text = value.normalize().replace(/\s+/g, ' ').trim()
    const lower = text.toLowerCase()
    let hits = 0
    let first = text.length
    for (const word of words) {
      const index = lower.indexOf(word)
      if (index === -1) continue
      found.add(word)
      hits++
      first = Math.min(first, index)
    }
    if (hits > score) {
      score = hits
      best = { field, excerpt: excerpt(text, first) }
    }
  }
  for (const note of task.notes) {
    consider('note', note)
    if (score === words.length) return best
  }
  for (const field of ['description', 'title', 'area', 'assignee', 'docPath', 'section'] as const) {
    consider(field, task[field])
  }
  return found.size === words.length ? best : null
}

const weights = { high: 3, medium: 2, low: 1, none: 0 }
const number = (task: Task) => Number(task.id.slice(3))
const oldest = (a: Task, b: Task) => a.createdAt.localeCompare(b.createdAt) || number(a) - number(b)
const recent = (a: Task, b: Task) => b.updatedAt.localeCompare(a.updatedAt) || number(b) - number(a)

export function comparePriority(a: Task, b: Task) {
  return weights[b.priority] - weights[a.priority] || oldest(a, b)
}

export function catchUp(tasks: Task[]) {
  const open = tasks.filter((t) => !t.archived && t.status !== 'done')
  const active = open.filter((t) => t.status === 'in_progress').sort(recent)
  const queued = open.filter((t) => t.status === 'todo').sort(comparePriority)
  const inbox = open.filter((t) => t.status === 'inbox')
  return {
    inProgress: active.slice(0, 5),
    inProgressCount: active.length,
    upNext: queued.slice(0, 3),
    inboxCount: inbox.length,
    oldestInbox: active.length || queued.length ? null : (inbox.sort(oldest)[0] ?? null),
  }
}
