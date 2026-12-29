import { createHash } from 'node:crypto'
import { github, type Entry } from './github.ts'
import { cachedCollection } from './doc-cache.ts'
import { type Env, type Member, HttpError, json } from './shared.ts'

const marker = '<!-- studiowick:v1 -->'
const hasMarker = (text: string) => text.split('\n').some((line) => line.trim() === marker)
const maxText = 256 * 1024
const maxAsset = 16 * 1024 * 1024
const maxCollection = 8 * 1024 * 1024
const assetTypes = new Map(
  Object.entries({
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp',
    avif: 'image/avif',
    mp4: 'video/mp4',
    webm: 'video/webm',
  }),
)

// All repository paths come from an enumerated docs tree. Block hidden
// files, traversal, Windows aliases, symlinks and submodules.
function safe(path: string) {
  return (
    typeof path === 'string' &&
    path.startsWith('docs/') &&
    path.length <= 240 &&
    path
      .split('/')
      .every(
        (part) =>
          /^[\p{L}\p{N}_-][\p{L}\p{N}_ .-]*$/u.test(part) &&
          !/[. ]$/.test(part) &&
          !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part),
      )
  )
}
function markdown(path: string) {
  return safe(path) && path.endsWith('.md')
}
function regular(entry: Entry) {
  return entry.type === 'blob' && entry.mode === '100644' && safe(entry.path)
}
function fileId(data: Uint8Array) {
  return createHash('sha1')
    .update('blob ' + data.byteLength + '\0')
    .update(data)
    .digest('hex')
}
function metadata(path: string, text: string) {
  const title = text.match(/^#\s+(.+)$/m)?.[1]?.trim() || path.split('/').pop()!.slice(0, -3)
  const status = text
    .slice(0, 1024)
    .match(/^\s*<!--\s*status:\s*(agreed|proposed|playtesting|historical)\s*-->/im)?.[1]
    .toLowerCase()
  return { path, title, status: status || 'unclassified' }
}
function decode(bytes: Uint8Array) {
  if (bytes.length > maxText) throw new HttpError(413, 'This document is too large for Studio.')
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new HttpError(422, 'Studio reads UTF-8 Markdown only.')
  }
}
function source(env: Env) {
  return env.LOCAL_DOCS ? 'local' : env.REPO + ':' + env.BRANCH
}

// Reuse immutable Git blobs across collection refreshes in the same isolate.
const cache = new Map<string, string>()
let cacheBytes = 0
function remember(key: string, text: string) {
  if (cache.has(key)) return
  while (cacheBytes + text.length * 2 > maxCollection) {
    const oldest = cache.keys().next().value!
    cacheBytes -= cache.get(oldest)!.length * 2
    cache.delete(oldest)
  }
  cache.set(key, text)
  cacheBytes += text.length * 2
}

async function published(env: Env) {
  const local = env.LOCAL_DOCS
  const repo = local ? null : await github(env)
  const tree = await repo?.tree()
  const files: Entry[] =
    tree?.files ?? (await local!.list()).map((path) => ({ path, type: 'blob', mode: '100644', sha: '' }))
  const entries = new Map(files.filter(regular).map((item) => [item.path, item]))
  async function read(path: string, max: number) {
    const item = entries.get(path)
    if (!item) throw new HttpError(404, 'Document or asset not found.')
    if ((item.size ?? 0) > max) throw new HttpError(413, 'File too large.')
    const bytes = local ? await local.read(path) : await repo!.bytes(item.sha)
    if (!bytes) throw new HttpError(404, 'File no longer exists.')
    if (bytes.length > max) throw new HttpError(413, 'File too large.')
    return bytes
  }
  async function document(path: string) {
    const item = entries.get(path)
    if (!markdown(path) || !item) throw new HttpError(404, 'Document not found.')
    const key = source(env) + '/' + item.sha
    let text = local ? undefined : cache.get(key)
    let sha = item.sha
    if (text === undefined) {
      const bytes = await read(path, maxText)
      text = decode(bytes)
      if (local) sha = fileId(bytes)
      else remember(key, text)
    }
    return { ...metadata(path, text), text, sha }
  }

  if (repo && (!entries.has('docs/index.md') || !hasMarker((await document('docs/index.md')).text))) {
    throw new HttpError(503, 'The shared branch is missing the Studio publication marker in docs/index.md.')
  }
  return { read, document, entries, tree, repo }
}

export async function loadCollection(env: Env, previous?: string) {
  const docs = await published(env)
  // The tree hash identifies every path and blob in the published folder.
  // Rechecking the same tree needs no page downloads or cache writes.
  if (previous && docs.tree?.revision === previous) return { revision: previous, documents: [] }
  const pages = [...docs.entries.values()]
    .filter((entry) => markdown(entry.path))
    .sort((a, b) => a.path.localeCompare(b.path))
  const documents = []
  let size = 0
  for (let i = 0; i < pages.length; i += 12) {
    const entries = pages.slice(i, i + 12)
    if (docs.repo) {
      const prefix = source(env) + '/'
      const missing = entries.filter((item) => !cache.has(prefix + item.sha))
      if (missing.some((item) => (item.size ?? 0) > maxText))
        throw new HttpError(413, 'A document exceeds 256 KiB.')
      if (missing.length > 1) {
        const texts = await docs.repo.texts(missing.map((item) => item.sha))
        texts.forEach((text, n) => {
          if (new TextEncoder().encode(text).length > maxText)
            throw new HttpError(413, 'A document exceeds 256 KiB.')
          remember(prefix + missing[n].sha, text.replace(/^\uFEFF/, ''))
        })
      }
    }
    const batch = await Promise.all(entries.map((item) => docs.document(item.path)))
    for (const item of batch) {
      size += item.text.length * 2
      if (size > maxCollection)
        throw new HttpError(413, 'This document collection is too large for a single request.')
      documents.push(item)
    }
  }
  return { revision: docs.tree?.revision ?? 'local', documents }
}

function asset(req: Request, mime: string, bytes: Uint8Array) {
  const headers = new Headers({
    'Content-Type': mime,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
  })
  // Support clients seeking through the video. Clients requesting
  // multiple ranges can fall back to the complete object.
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('Range') || '')
  let start = 0
  let end = bytes.length
  if (range) {
    start = range[1] ? Number(range[1]) : Math.max(0, end - Number(range[2]))
    if (range[1] && range[2]) end = Math.min(Number(range[2]) + 1, end)
    if (start >= end) {
      headers.set('Content-Range', 'bytes */' + bytes.length)
      return new Response(null, { status: 416, headers })
    }
    headers.set('Content-Range', 'bytes ' + start + '-' + (end - 1) + '/' + bytes.length)
  }
  headers.set('Content-Length', String(end - start))
  return new Response(bytes.subarray(start, end) as Uint8Array<ArrayBuffer>, {
    headers,
    status: range ? 206 : 200,
  })
}

export async function documents(
  req: Request,
  env: Env,
  _member: Member,
  ctx?: ExecutionContext,
): Promise<Response> {
  const { pathname, searchParams } = new URL(req.url)
  const path = searchParams.get('path') ?? ''
  switch (req.method + ' ' + pathname) {
    case 'GET /api/docs': {
      const snapshot = await cachedCollection(env, loadCollection, searchParams.get('revision'), ctx)
      if (!snapshot) return json({ refreshing: true }, 202)
      if (snapshot.documents && searchParams.get('include') !== 'text') {
        return json({ ...snapshot, documents: snapshot.documents.map(({ text, ...meta }) => meta) })
      }
      return json(snapshot)
    }
    case 'GET /api/docs/recent': {
      const docs = await published(env)
      const paths = [...docs.entries.keys()].filter((path) => markdown(path) && !path.startsWith('docs/archive/'))
      const limit = 6
      const changes = docs.repo
        ? await docs.repo.recent(paths, docs.tree!.commit, limit)
        : ((await env.LOCAL_DOCS?.recent?.(paths, limit)) ?? [])
      return json({ revision: docs.tree?.revision ?? 'local', changes })
    }
    case 'GET /api/doc':
      if (!markdown(path)) throw new HttpError(400, 'Choose a document in docs/.')
      return json(await (await published(env)).document(path))
    case 'GET /api/history': {
      if (!markdown(path)) throw new HttpError(400, 'Choose a document in docs/.')
      const docs = await published(env)
      if (!docs.entries.has(path)) throw new HttpError(404, 'Document not found.')
      const historyFor = (file: string) =>
        docs.repo ? docs.repo.history(file, docs.tree!.commit) : (env.LOCAL_DOCS?.history?.(file) ?? [])
      return json({ history: await historyFor(path) })
    }
    case 'GET /api/asset': {
      const mime = assetTypes.get(path.split('.').pop()!.toLowerCase())
      if (!mime || !safe(path)) throw new HttpError(400, 'Choose an image or video in docs/.')
      return asset(req, mime, await (await published(env)).read(path, maxAsset))
    }
    default:
      throw new HttpError(404, 'Document endpoint not found.')
  }
}
