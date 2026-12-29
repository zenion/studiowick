import { createHash } from 'node:crypto'
import { createReadStream, openAsBlob } from 'node:fs'
import { execFile, type ExecFileException } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { AwsClient } from 'aws4fetch'
import { z } from 'zod'

const contentType = (key: string) =>
  key.endsWith('.json')
    ? 'application/json'
    : key.endsWith('.flac')
      ? 'audio/flac'
      : key.endsWith('.vtt')
        ? 'text/vtt; charset=utf-8'
        : 'audio/mp4'

// A single immutable upload per object. An interrupted run can resume only
// when the previous upload has the same checksum. Never replace recorded audio.
export async function putFile(key: string, path: string) {
  const {
    R2_ENDPOINT: endpoint,
    R2_BUCKET: bucket,
    R2_ACCESS_KEY_ID: accessKeyId,
    R2_SECRET_ACCESS_KEY: secretAccessKey,
  } = process.env
  if (
    !endpoint ||
    !/^https:\/\/[a-f0-9]{32}(\.(eu|fedramp))?\.r2\.cloudflarestorage\.com\/?$/.test(endpoint) ||
    !bucket ||
    !/^[a-z0-9-]{3,63}$/.test(bucket) ||
    !accessKeyId ||
    !secretAccessKey
  )
    throw Error('Configure the R2 S3 endpoint, bucket and bucket-scoped keys.')
  const client = new AwsClient({ service: 's3', region: 'auto', accessKeyId, secretAccessKey })
  const url = new URL('/' + bucket + '/' + key, endpoint)
  const body = await openAsBlob(path)
  if (!body.size || body.size > 5 * 1024 ** 3) throw Error('Expected a nonempty file up to 5 GiB.')
  const hash = createHash('sha256')
  for await (const block of createReadStream(path)) hash.update(block)
  const digest = hash.digest('hex')
  const headers = {
    'Content-Type': contentType(key),
    'X-Amz-Content-Sha256': digest,
    'x-amz-meta-sha256': digest,
    'If-None-Match': '*',
  }
  const res = await client.fetch(url, {
    method: 'PUT',
    headers,
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(300_000),
  })
  if (res.ok) return
  if (res.status === 412) {
    const existing = await client.fetch(url, { method: 'HEAD', redirect: 'error' })
    if (existing.ok && existing.headers.get('x-amz-meta-sha256') === digest) return
    throw Error('A different object already uses this key. Choose a new session ID.')
  }
  throw Error('R2 upload failed with status ' + res.status)
}

export type Upload = { key: string; path: string }

// The CLI owns its OAuth session. Keep diagnostic codes, but never attach the
// command or raw output to the error. Both can contain account details or paths.
function cfFailure(action: string, error: unknown) {
  const { stderr, code } = error as ExecFileException
  const status = String(stderr ?? '').match(/\b(?:4\d\d|5\d\d|1\d{4})\b/)?.[0]
  return Error(
    'cf r2 objects ' +
      action +
      ' failed. Check the profile, bucket and Workers R2 Storage Write permission.' +
      (status ? ' Status ' + status : ''),
    { cause: { code: error instanceof SyntaxError ? 'INVALID_JSON' : code, status } },
  )
}

async function cf(args: string[]): Promise<unknown> {
  const cli = fileURLToPath(import.meta.resolve('cf/package.json').replace(/package\.json$/, 'bin/cf'))
  try {
    // The uploader only needs R2. Avoid making cf load a half-configured
    // Worker when the user supplies a bucket without a deployment queue.
    const env = { ...process.env }
    delete env.STUDIO_SESSION_BUCKET
    delete env.STUDIO_SESSION_QUEUE
    delete env.STUDIO_RECORDER_SERVICE
    const { stdout } = await promisify(execFile)(process.execPath, [cli, 'r2', 'objects', ...args], {
      env,
      windowsHide: true,
      timeout: 300_000,
      maxBuffer: 8 * 1024 * 1024,
    })
    return JSON.parse(stdout)
  } catch (error) {
    throw cfFailure(args[0], error)
  }
}

const object = z.object({ key: z.string(), size: z.coerce.number().int().nonnegative(), etag: z.string() })
const unwrap = (value: unknown) => (value && typeof value === 'object' && 'result' in value ? value.result : value)

// The REST CLI has no atomic create-only switch. For a dedicated import prefix
// use a single publisher, compare all existing objects before any write, and
// verify each R2 single-part ETag. S3 above also supports concurrent publishers.
export async function cfPublisher(base: string, files: Upload[], profile: string, request = cf) {
  const bucket = process.env.STUDIO_SESSION_BUCKET
  if (
    !bucket ||
    !/^[a-z0-9-]{3,63}$/.test(bucket) ||
    !/^[a-f0-9]{32}$/.test(process.env.CLOUDFLARE_ACCOUNT_ID ?? '')
  )
    throw Error('Set STUDIO_SESSION_BUCKET and CLOUDFLARE_ACCOUNT_ID for the private recordings bucket.')
  if (!/^[a-zA-Z0-9_-]+$/.test(profile)) throw Error('Invalid cf profile name.')
  const flags = ['--bucket-name', bucket, '--profile', profile]
  const existing = new Map<string, z.infer<typeof object>>()
  let after = ''
  for (;;) {
    const result = await request([
      'list',
      ...flags,
      '--prefix',
      base,
      '--per-page',
      '1000',
      ...(after ? ['--start-after', after] : []),
    ])
    const rows = z.array(object).parse(unwrap(result))
    if (!rows.length) break
    for (const item of rows) {
      if (!item.key.startsWith(base) || existing.has(item.key)) throw Error('Unexpected R2 listing.')
      existing.set(item.key, item)
    }
    after = rows.at(-1)!.key
  }
  const expected = new Map<string, { etag: string; size: number }>()
  const matches = (item: z.infer<typeof object>, key: string) => {
    const file = expected.get(key)
    return (
      file &&
      item.key === key &&
      file.size === item.size &&
      file.etag === item.etag.replaceAll('"', '').toLowerCase()
    )
  }
  for (const { key, path } of files) {
    const hash = createHash('md5')
    let size = 0
    for await (const block of createReadStream(path)) {
      size += block.length
      if (size > 300_000_000) throw Error('File exceeds the 300 MB cf upload limit. Use the S3 uploader.')
      hash.update(block)
    }
    if (!size) throw Error('Empty file in session.')
    expected.set(base + key, { size, etag: hash.digest('hex') })
  }
  // Hosted comparison artifacts are outside the original upload set. Only
  // ignore known artifacts after the original manifest was committed.
  if (existing.has(base + 'manifest.json')) {
    for (const extra of [
      'generated.json',
      'generated-claim.json',
      'generated-retry-claim.json',
      'generated-retry-response.json',
      'generated-retry-error.json',
      'generated-response.json',
      'generated-error.json',
      'generated-approved.json',
      'topics-claim.json',
      'topics-response.json',
      'topics-error.json',
      'topics.json',
      'topics-approved.json',
    ]) {
      existing.delete(base + extra)
    }
  }
  for (const [key, item] of existing)
    if (!matches(item, key)) throw Error('R2 already contains different session data. Choose a fresh session ID.')
  if (existing.has(base + 'manifest.json') && existing.size !== expected.size)
    throw Error('The committed R2 session is incomplete. Do not change a published session in place.')
  return async (key: string, path: string) => {
    if (existing.has(key)) return
    if (!expected.has(key)) throw Error('Unexpected upload key.')
    const uploaded = await request(['put', key, ...flags, '--file', path, '--content-type', contentType(key)])
    if (!matches(object.parse(unwrap(uploaded)), key))
      throw Error('Uploaded R2 object failed integrity verification.')
  }
}
