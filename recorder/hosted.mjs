import { createHash } from 'node:crypto'
import { createReadStream, openAsBlob } from 'node:fs'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'

// The dedicated Worker intercepts this reserved hostname before startup.
// No public endpoint, Cloudflare token or S3 credentials enter the image.
export async function uploadHosted(key, file, send = fetch) {
  const digest = createHash('sha256')
  const notification = Buffer.isBuffer(file)
  if (notification) digest.update(file)
  else for await (const part of createReadStream(file)) digest.update(part)
  const sha256 = digest.digest('hex')
  const body = notification ? file : await openAsBlob(file)
  // DM progress is best effort. Do not hold up the audio commit on a retry.
  for (let attempt = 0; attempt < (notification ? 1 : 3); attempt++) {
    if (attempt) await delay(attempt * 1500)
    try {
      const res = await send('http://studio-ingest.invalid/' + key, {
        method: 'PUT',
        body,
        headers: { 'x-content-sha256': sha256 },
        redirect: 'error',
        signal: AbortSignal.timeout(notification ? 5000 : 300_000),
      })
      await res.body?.cancel()
      if (res.status === 204) return
      if (res.status < 500 && res.status !== 429) break
    } catch {
      /* bounded retry with the same create-only object */
    }
  }
  throw Error('Private session transfer failed')
}

export function hostState({ active, shuttingDown, failed, connected, permitted }) {
  if (active) return active.stopping ? 'saving' : 'recording'
  if (shuttingDown) return 'stopping'
  if (failed) return 'failed'
  if (!connected) return 'starting'
  return permitted ? 'ready' : 'blocked'
}

export function controlStatus(method, path, state) {
  if (method === 'GET' && path === '/status') return { status: 200, state }
  if (method !== 'POST' || path !== '/sleep') return { status: 404 }
  if (!['ready', 'failed', 'blocked'].includes(state)) return { status: 409, state }
  return { status: 202, state: 'stopping' }
}

async function receiveInteraction(req, dispatch) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return 400
  const chunks = []
  let size = 0
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length
      if (size > 8192) return 400
      chunks.push(chunk)
    }
    return dispatch(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  } catch {
    return 400
  }
}

export function createHostServer(state, shutdown, dispatch, attendance) {
  // Only the hosting Durable Object can connect to this port. Status probes
  // cannot extend the ready window or initiate Discord capture.
  return createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/attendance') {
      const ids = attendance()
      res.writeHead(ids === undefined ? 503 : 200, {
        'content-type': 'application/json',
        connection: 'close',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify({ ids: ids ?? null }))
      return
    }
    if (req.method === 'POST' && req.url === '/interaction') {
      const status = await receiveInteraction(req, dispatch)
      res.writeHead(status, { connection: 'close', 'cache-control': 'no-store' })
      res.end()
      return
    }
    const result = controlStatus(req.method, req.url, state())
    res.writeHead(result.status, { 'content-type': 'application/json', connection: 'close' })
    res.end(JSON.stringify({ state: result.state }))
    if (result.status === 202) void shutdown()
  })
}

export function serveHost(state, shutdown, dispatch, attendance) {
  const server = createHostServer(state, shutdown, dispatch, attendance)
  server.listen(8080, '0.0.0.0')
  const idle = setTimeout(() => {
    if (!['recording', 'saving'].includes(state())) void shutdown()
  }, 10 * 60_000)
  return () => {
    clearTimeout(idle)
    server.close()
  }
}
