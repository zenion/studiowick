import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react'
import type { Task } from '../src/search.ts'

export type Person = { id: string; login: string; role: string }
export type Doc = { title: string; path: string; status: string; sha: string; text: string }
export type Activity = { id: number; actor: string; action: string; subject: string; link: string; at: string }
export type Studio = {
  tasks: Task[]
  docs: Doc[]
  activity: Activity[]
  members: Person[]
  isPrimary?: true
  me: Person
  local: boolean
  canEdit: boolean
  docsMessage: string
  workspace: string
  branch: string
  repo: string
  reload: () => Promise<void>
  notify: (msg: string) => void
}
export const Context = createContext<Studio | null>(null)
export function useStudio() {
  return useContext(Context)!
}
export const errorText = (e: unknown) => (e instanceof Error ? e.message : 'The request failed.')
export async function api<T>(url: string, method = 'GET', data?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    method,
    signal,
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
  const result: unknown = response.status === 204 ? {} : await response.json()
  signal?.throwIfAborted()
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new Event('signed-out'))
    const details = result && typeof result === 'object' ? result : {}
    const message = 'error' in details && typeof details.error === 'string' ? details.error : ''
    throw Object.assign(new Error(message || 'Could not reach the workspace.'), details, {
      status: response.status,
    })
  }
  return result as T
}
export const stamp = (s: string) =>
  new Date(s).toLocaleString('en', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
export const titleOf = (doc: Doc) => doc.title
export const linkTo = (path: string, section = '') =>
  '#/docs/' + encodeURI(path) + (section ? '?section=' + encodeURIComponent(section) : '')
export const taskAt = (path: string, section = '') => '#/tasks/new?' + new URLSearchParams({ doc: path, section })
export function Modal({ close, children, title }: { close: () => void; children: ReactNode; title: string }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])
  return (
    <dialog
      className="popup"
      ref={dialog}
      aria-label={title}
      onClick={(e) => {
        if (e.target === dialog.current) close()
      }}
      onCancel={close}
    >
      <div>{children}</div>
    </dialog>
  )
}
export function Avatar({ name }: { name: string }) {
  return (
    <span className="avatar" aria-hidden>
      {name.slice(0, 2).toUpperCase()}
    </span>
  )
}
