import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { backgroundRefresh, invalidate } from './doc-cache.ts'
import { loadCollection } from './documents.ts'
import { type Env, HttpError, json } from './shared.ts'

// The endpoint never consumes document content from a delivery. GitHub's
// signed push tells us when to re-read the configured branch with our own app.
type Push = {
  repository?: { full_name?: string }
  ref?: string
  forced?: boolean
  created?: boolean
  deleted?: boolean
  commits?: { added?: string[]; removed?: string[]; modified?: string[] }[]
}

function affectsDocs(event: Push) {
  const commits = event.commits
  if (event.forced || event.created || event.deleted || !commits?.length || commits.length >= 2048) return true
  // If path information was omitted, err on the side of checking the tree.
  return commits.some((c) =>
    [c.added, c.removed, c.modified].some(
      (paths) => !Array.isArray(paths) || paths.some((p) => p.startsWith('docs/') || p === 'docs'),
    ),
  )
}

export async function docsWebhook(req: Request, env: Env, ctx: Pick<ExecutionContext, 'waitUntil'>) {
  const secret = env.DOCS_WEBHOOK_SECRET
  if (req.method !== 'POST' || !secret || env.LOCAL_DOCS) throw new HttpError(404, 'Unknown webhook.')
  const sig = /^sha256=([a-f0-9]{64})$/.exec(req.headers.get('X-Hub-Signature-256') ?? '')
  if (!sig || !req.body) throw new HttpError(401, 'Invalid signature.')
  const hmac = createHmac('sha256', secret)
  const reader = req.body.getReader()
  const parts: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    size += value.length
    if (size > 2 * 1024 * 1024) {
      await reader.cancel()
      throw new HttpError(413, 'Delivery too large.')
    }
    hmac.update(value)
    parts.push(value)
  }
  if (!timingSafeEqual(hmac.digest(), Buffer.from(sig[1], 'hex'))) throw new HttpError(401, 'Invalid signature.')
  let event: Push
  try {
    event = JSON.parse(Buffer.concat(parts).toString('utf8'))
  } catch {
    throw new HttpError(400, 'Invalid payload.')
  }
  if (event?.repository?.full_name !== env.REPO) throw new HttpError(403, 'Unexpected repository.')
  const type = req.headers.get('X-GitHub-Event')
  if (type === 'ping') {
    backgroundRefresh(env, ctx, loadCollection)
    return json({ ok: true })
  }
  if (type !== 'push' || event.ref !== 'refs/heads/' + env.BRANCH || !affectsDocs(event)) {
    return new Response(null, { status: 204 })
  }
  await invalidate(env)
  if (!event.deleted) backgroundRefresh(env, ctx, loadCollection)
  return json({ refreshing: !event.deleted }, 202)
}
