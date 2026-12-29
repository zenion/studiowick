import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { checkInterval, command, hardLimit, idleGrace, ingest, renew } from './control.ts'
import { controlStatus, hostState, uploadHosted } from '../hosted.mjs'

const id = 'discord-11111111-1111-4111-b111-111111111111'
const key = 'design-sessions/' + id + '/'
const base = 'http://studio-ingest.invalid/'
const request = (path, method = 'GET') => new Request('https://recorder/' + path, { method })

test('only explicit POST wake starts a single sleeping instance, status cannot start or duplicate it', async () => {
  let starts = 0
  const instance = {
    running: false,
    getTcpPort(port) {
      assert.equal(port, 8080)
      return { fetch: () => Response.json({ state: 'ready', secret: 'private' }) }
    },
  }
  const send = (req) =>
    command(req, instance, async () => {
      starts++
      instance.running = true
    })
  assert.equal((await send(request('wake'))).status, 404)
  assert.equal((await send(new Request('https://public.example/wake', { method: 'POST' }))).status, 404)
  assert.equal((await send(request('wake?foo', 'POST'))).status, 404)
  assert.equal((await send(request('ingest', 'PUT'))).status, 404)
  assert.deepEqual(await (await send(request('status'))).json(), { state: 'offline' })
  assert.deepEqual(await (await send(request('sleep', 'POST'))).json(), { state: 'offline' })
  assert.equal(starts, 0)
  const wake = await send(request('wake', 'POST'))
  assert.equal(wake.status, 202)
  assert.deepEqual(await wake.json(), { state: 'starting' })
  assert.deepEqual(await (await send(request('wake', 'POST'))).json(), { state: 'ready' })
  assert.equal(starts, 1)
})

test('alarms renew active instances only and enforce the absolute cutoff', async () => {
  let resets = 0
  const instance = {
    running: false,
    async setInactivityTimeout(ms) {
      assert.equal(ms, idleGrace)
      resets++
    },
    async destroy() {
      this.running = false
    },
  }
  assert.equal(await renew(instance, hardLimit, 0), undefined)
  instance.running = true
  assert.equal(await renew(instance, hardLimit, 0), checkInterval)
  assert.equal(await renew(instance, hardLimit, hardLimit - 5), hardLimit)
  assert.equal(await renew(instance, hardLimit, hardLimit), undefined)
  assert.equal(resets, 2)
  assert.equal(instance.running, false)
})

test('the bot reports missing Discord permissions, protects capture and draining, and only sleeps when idle', async () => {
  assert.equal(hostState({ connected: false }), 'starting')
  assert.equal(hostState({ connected: true, permitted: false }), 'blocked')
  assert.equal(hostState({ connected: true, permitted: true }), 'ready')
  assert.equal(hostState({ failed: true }), 'failed')
  for (const stopping of [false, true]) {
    const state = hostState({ active: { stopping }, connected: true })
    assert.equal(state, stopping ? 'saving' : 'recording')
    const instance = {
      running: true,
      getTcpPort: () => ({
        fetch(url, options) {
          const health = controlStatus(options.method, new URL(url).pathname, state)
          return Response.json({ state: health.state }, { status: health.status })
        },
      }),
    }
    const blocked = await command(request('sleep', 'POST'), instance, assert.fail)
    assert.equal(blocked.status, 409)
    assert.deepEqual(await blocked.json(), { state })
  }
  assert.equal(controlStatus('GET', '/sleep', 'ready').status, 404)
  assert.equal(controlStatus('POST', '/sleep', 'ready').status, 202)
  const cold = {
    running: true,
    getTcpPort: () => {
      throw Error('closed')
    },
  }
  assert.equal((await command(request('sleep', 'POST'), cold, assert.fail)).status, 409)
})

test('private ingress streams a checksummed file only into the assigned recording prefix', async () => {
  const input = fileURLToPath(import.meta.url)
  const digest = createHash('sha256')
    .update(await readFile(input))
    .digest('hex')
  let writes = 0
  const bucket = {
    async put(path, body, options) {
      writes++
      assert.equal(path, key + 'source/2.flac')
      assert.equal(options.httpMetadata.contentType, 'audio/flac')
      assert.equal(options.customMetadata.sha256, digest)
      assert.equal(options.sha256, digest)
      assert.deepEqual(options.onlyIf, { etagDoesNotMatch: '*' })
      assert.equal(
        createHash('sha256')
          .update(await new Response(body).bytes())
          .digest('hex'),
        digest,
      )
      return {}
    },
  }
  await uploadHosted(key + 'source/2.flac', input, (url, options) => {
    const headers = { ...options.headers, 'content-length': String(options.body.size) }
    return ingest(new Request(url, { ...options, headers }), bucket, id)
  })
  assert.equal(writes, 1)
  for (const path of [
    'raw/0.opuslog',
    'source/12.flac',
    'chunks/0/180.flac',
    'review.json',
    '../other/manifest.json',
  ]) {
    const denied = await ingest(new Request(base + key + path, { method: 'PUT', body: 'content' }), bucket, id)
    assert.equal(denied.status, 404)
  }
  assert.equal((await ingest(new Request(base + key + 'manifest.json'), bucket, id)).status, 404)
  assert.equal(writes, 1)
})

test('retry of a committed object must match SHA-256', async () => {
  const sha256 = 'a'.repeat(64)
  const retry = () =>
    new Request(base + key + 'chunks/11/179.flac', {
      method: 'PUT',
      body: 'abc',
      headers: { 'content-length': '3', 'x-content-sha256': sha256 },
    })
  const bucket = { put: async () => null, head: async () => ({ customMetadata: { sha256 } }) }
  assert.equal((await ingest(retry(), bucket, id)).status, 204)
  bucket.head = async () => ({ customMetadata: { sha256: 'b'.repeat(64) } })
  assert.equal((await ingest(retry(), bucket, id)).status, 409)
  assert.equal((await ingest(retry(), bucket, 'another-session')).status, 404)
})
