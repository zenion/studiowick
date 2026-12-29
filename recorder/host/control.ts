import { notificationUpload } from './progress.ts'

// Studiowick owner controls and verified Discord interactions share one private bot.
export type Settings = {
  DISCORD_APPLICATION_ID: string
  DISCORD_PUBLIC_KEY: string
  DISCORD_BOT_TOKEN: string
  DISCORD_GUILD_ID: string
  DISCORD_VOICE_CHANNEL_ID: string
  RECORDER_SPEAKERS: string
  STUDIO_ORIGIN: string
  SESSION_BUCKET: R2Bucket
}
export const idleGrace = 20 * 60_000
export const checkInterval = 5 * 60_000
export const hardLimit = 7 * 60 * 60_000
export const ingestHost = 'studio-ingest.invalid'

export function action(req: Request) {
  const url = new URL(req.url)
  if (url.origin !== 'https://recorder' || url.search) return
  if (req.method === 'GET' && url.pathname === '/status') return 'status'
  if (req.method === 'POST' && url.pathname === '/wake') return 'wake'
  if (req.method === 'POST' && url.pathname === '/sleep') return 'sleep'
}

export async function renew(
  container: Pick<Container, 'running' | 'destroy' | 'setInactivityTimeout'>,
  until: number | undefined,
  now = Date.now(),
) {
  if (!container.running) return
  if (!until || now >= until) {
    await container.destroy()
    return
  }
  await container.setInactivityTimeout(idleGrace)
  return Math.min(until, now + checkInterval)
}

export function reply(state: string, status = 200) {
  return Response.json({ state }, { status, headers: { 'cache-control': 'no-store' } })
}

export async function command(
  req: Request,
  container: Pick<Container, 'running' | 'getTcpPort'>,
  start: () => Promise<void>,
) {
  const operation = action(req)
  if (!operation) return new Response(null, { status: 404 })
  if (!container.running) {
    if (operation !== 'wake') return reply('offline')
    await start()
    return reply('starting', 202)
  }
  // A running instance can still be booting. Never use a failed health
  // check as permission to start another bot or interrupt a recording.
  const sleep = operation === 'sleep'
  try {
    const result = await container.getTcpPort(8080).fetch('http://recorder/' + (sleep ? 'sleep' : 'status'), {
      method: sleep ? 'POST' : 'GET',
      signal: AbortSignal.timeout(3000),
    })
    const { state } = await result.json<{ state: string }>()
    if (!['starting', 'ready', 'blocked', 'recording', 'saving', 'stopping', 'failed'].includes(state))
      throw Error()
    return reply(state, sleep ? (state === 'stopping' ? 202 : 409) : 200)
  } catch {
    return reply(container.running ? 'starting' : 'offline', sleep && container.running ? 409 : 200)
  }
}

// Only one fresh prefix per wake. The container can neither read nor
// enumerate the bucket. Raw journals and arbitrary file names never pass.
export async function ingest(request: Request, bucket: R2Bucket, id: string) {
  const url = new URL(request.url)
  const prefix = '/design-sessions/' + id + '/'
  const allowed =
    /^(?:chunks\/(?:[0-9]|1[01])\/(?:[0-9]|[1-9][0-9]|1[0-7][0-9])\.flac|source\/(?:[0-9]|1[01])\.flac|audio\.m4a|manifest\.json|notification\.json)$/
  if (
    !id ||
    request.method !== 'PUT' ||
    url.hostname !== ingestHost ||
    url.search ||
    !url.pathname.startsWith(prefix) ||
    !allowed.test(url.pathname.slice(prefix.length))
  ) {
    return new Response(null, { status: 404 })
  }
  const key = url.pathname.slice(1)
  const sha256 = request.headers.get('x-content-sha256') ?? ''
  const size = Number(request.headers.get('content-length'))
  const max = key.endsWith('.json') ? 600_000 : key.includes('/chunks/') ? 10 * 1024 ** 2 : 3 * 1024 ** 3
  if (!request.body || !/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(size) || size < 1 || size > max) {
    return new Response(null, { status: 400 })
  }
  const body = key.endsWith('/notification.json') ? await notificationUpload(request, size) : request.body
  if (!body) return new Response(null, { status: 400 })
  const contentType = key.endsWith('.json')
    ? 'application/json'
    : key.endsWith('.flac')
      ? 'audio/flac'
      : 'audio/mp4'
  try {
    const stored = await bucket.put(key, body, {
      sha256,
      customMetadata: { sha256 },
      httpMetadata: { contentType },
      onlyIf: { etagDoesNotMatch: '*' },
    })
    if (!stored && (await bucket.head(key))?.customMetadata?.sha256 !== sha256) {
      return new Response(null, { status: 409 })
    }
    return new Response(null, { status: 204 })
  } catch {
    return new Response(null, { status: 503 })
  }
}
