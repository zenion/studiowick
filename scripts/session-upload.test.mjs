import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { cfPublisher, putFile } from './session-upload.ts'
import { publish, validatePublication } from './sessions.ts'

test('R2 signs writes with the file digest and resumes only identical content', async (t) => {
  const file = import.meta.filename
  const content = await readFile(file)
  const digest = createHash('sha256').update(content).digest('hex')
  const prefix = 'archive/design-sessions/test/transcript.vtt'
  const env = {
    R2_ENDPOINT: 'https://' + 'a'.repeat(32) + '.r2.cloudflarestorage.com',
    R2_BUCKET: 'test-bucket',
    R2_ACCESS_KEY_ID: 'example',
    R2_SECRET_ACCESS_KEY: 'test',
  }
  const previous = process.env
  process.env = { ...previous, ...env }
  const original = globalThis.fetch
  t.after(() => {
    globalThis.fetch = original
    process.env = previous
  })
  const methods = []
  let existing
  globalThis.fetch = async (req) => {
    methods.push(req.method)
    assert.equal(req.url, env.R2_ENDPOINT + '/test-bucket/' + prefix)
    assert.match(req.headers.get('authorization'), /AWS4-HMAC-SHA256/)
    if (req.method === 'HEAD') return new Response(null, { headers: { 'x-amz-meta-sha256': existing } })
    assert.equal(req.method, 'PUT')
    assert.equal(req.headers.get('if-none-match'), '*')
    assert.equal(req.headers.get('x-amz-content-sha256'), digest)
    assert.equal(req.headers.get('content-type'), 'text/vtt; charset=utf-8')
    assert.deepEqual(Buffer.from(await req.arrayBuffer()), content)
    if (existing) return new Response(null, { status: 412 })
    existing = req.headers.get('x-amz-meta-sha256')
    return new Response(null, { status: 200 })
  }
  await putFile(prefix, file)
  await putFile(prefix, file)
  existing = 'different'
  await assert.rejects(() => putFile(prefix, file), /different object/)
  assert.deepEqual(methods, ['PUT', 'PUT', 'HEAD', 'PUT', 'HEAD'])
})

test('publication checks the original review IDs and both forms of narrative before uploading', () => {
  const cues = [{ id: 'spoken' }]
  const items = [{ id: 'item-72', cueIds: ['spoken'] }]
  const summary = {
    origin: 'manual',
    overview: 'A call',
    sections: [{ title: 'Test', body: 'An idea', cueIds: ['spoken'] }],
  }
  validatePublication(cues, items, summary)
  validatePublication(cues, { summary, items })
  validatePublication(cues, items)
  assert.throws(() => validatePublication([], items, summary), /missing cue/)
  assert.throws(() => validatePublication(cues, [...items, ...items]), /duplicate item/)
  assert.throws(() => validatePublication(cues, { summary, items }, summary), /Conflicting/)
})

test('cf profile uploads existing outputs before a single manifest, resumes verified data and refuses collisions', async (t) => {
  const previous = process.env
  process.env = { ...previous, STUDIO_SESSION_BUCKET: 'studio-test', CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32) }
  t.after(() => {
    process.env = previous
  })
  const base = 'design-sessions/trial/'
  const files = [
    'source/0.flac',
    'chunks/0/0.flac',
    'audio.m4a',
    'manifest.json',
    'transcript.vtt',
    'transcript.json',
    'summary.json',
    'narrative.json',
    'whisper/0/0.json',
  ].map((key) => ({ key, path: import.meta.filename }))
  const content = await readFile(import.meta.filename)
  const etag = createHash('md5').update(content).digest('hex')
  const states = new Map()
  const uploads = []
  const request = async (args) => {
    assert.equal(args[args.indexOf('--profile') + 1], 'example')
    assert.equal(args[args.indexOf('--bucket-name') + 1], 'studio-test')
    if (args[0] === 'list') {
      const after = args.includes('--start-after') ? args[args.indexOf('--start-after') + 1] : ''
      return [...states.keys()]
        .sort()
        .filter((key) => key > after)
        .slice(0, 3)
        .map((key) => states.get(key))
    }
    assert.equal(args[0], 'put')
    const key = args[1]
    assert.ok(!states.has(key))
    uploads.push(key.slice(base.length))
    const row = { key, etag, size: String(content.length) }
    states.set(key, row)
    return row
  }
  const publisher = () => cfPublisher(base, files, 'example', request)
  await publish(base, files, await publisher())
  assert.equal(uploads[0], 'whisper/0/0.json')
  assert.equal(uploads.at(-1), 'manifest.json')
  assert.equal(uploads.length, files.length)
  const extra = base + 'generated.json'
  states.set(extra, { key: extra, etag, size: 346 })
  await publish(base, files, await publisher())
  assert.equal(uploads.length, files.length)
  states.delete(extra)
  states.delete(base + 'narrative.json')
  await assert.rejects(publisher, /incomplete/)
  states.delete(base + 'manifest.json')
  await publish(base, files, await publisher())
  assert.deepEqual(uploads.slice(-2), ['narrative.json', 'manifest.json'])
  states.get(base + 'summary.json').etag = 'bad'
  await assert.rejects(publisher, /different session/)
})

test('a failed media or transcript upload never commits the session', async () => {
  const files = ['manifest.json', 'summary.json', 'transcript.json'].map((key) => ({
    key,
    path: import.meta.filename,
  }))
  const sent = []
  await assert.rejects(
    () =>
      publish('test/', files, async (key) => {
        sent.push(key)
        if (key === 'test/summary.json') throw Error('No connection')
      }),
    /No connection/,
  )
  assert.ok(!sent.includes('test/manifest.json'))
})
