import type { Doc } from './context.tsx'

export type CollectionResponse =
  | { revision: string; documents: Doc[]; refreshing?: boolean; checkedAt?: string }
  | { revision: string; unchanged: true; refreshing?: boolean; checkedAt?: string }
  | { refreshing: true }

export type Collection = {
  docs: Doc[]
  revision: string
  refreshing?: boolean
  checkedAt?: string
  error?: string
}

export const emptyCollection: Collection = { docs: [], revision: '' }

// A collection belongs to one signed-in session. Workspace polls may overlap
// a slow GitHub read, but never cancel it or start another one for that user.
export function documentReader(
  id: string,
  local: boolean,
  load: (url: string, signal: AbortSignal) => Promise<CollectionResponse>,
  update: (next: Collection) => void,
) {
  const controller = new AbortController()
  const { signal } = controller
  let collection = emptyCollection
  let busy = false
  let retry: ReturnType<typeof setTimeout> | undefined

  async function refresh(quickRetry = true) {
    if (busy || signal.aborted) return
    busy = true
    clearTimeout(retry)
    try {
      // The preview's revision is always "local", even after a file changes.
      const revision = !local && collection.revision ? '&revision=' + encodeURIComponent(collection.revision) : ''
      const result = await load('/api/docs?include=text' + revision, signal)
      if (signal.aborted) return
      if ('revision' in result) {
        if ('unchanged' in result && result.revision !== collection.revision)
          throw new Error('Could not confirm the document revision.')
        collection = {
          docs: 'documents' in result ? result.documents : collection.docs,
          revision: result.revision,
          checkedAt: result.checkedAt,
          refreshing: result.refreshing,
        }
      } else {
        // A push superseded our copy. Wait for the new revision before showing it.
        collection = emptyCollection
      }
      update(collection)
      // Check a rebuild once before the next visible workspace poll. A background
      // tab or an extended GitHub outage should not start a retry loop.
      if (result.refreshing && quickRetry) retry = setTimeout(() => refresh(false), 3000)
    } catch (e) {
      if (!signal.aborted)
        update({
          ...collection,
          refreshing: false,
          error: e instanceof Error ? e.message : 'Documents unavailable.',
        })
    } finally {
      busy = false
    }
  }

  return {
    id,
    refresh,
    close() {
      controller.abort()
      clearTimeout(retry)
    },
  }
}
