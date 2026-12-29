import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { command, ingest } from './control.ts'
import { progress } from './progress.ts'

const id = 'discord-11111111-1111-4111-b111-111111111111'
const key = 'design-sessions/' + id + '/notification.json'
const userId = '1'.repeat(18),
  channelId = '2'.repeat(18),
  messageId = '3'.repeat(18)
const target = { channelId, messageId, userId }
const dm = { id: channelId, type: 1, recipients: [{ id: userId }] }
const url = 'https://recorder/progress'
const base = 'https://discord.com/api/v10/channels/' + channelId
const event = (phase = 'ready') => ({ id, phase })
function request(data = event(), path = url, type = 'application/json') {
  return new Request(path, {
    method: 'POST',
    headers: { 'content-type': type },
    body: typeof data === 'string' ? data : JSON.stringify(data),
  })
}
function env(meta = target) {
  return {
    STUDIO_ORIGIN: 'https://studio.example.com',
    DISCORD_BOT_TOKEN: 'fixture',
    RECORDER_SPEAKERS: JSON.stringify({ [userId]: 'A', ['4'.repeat(18)]: 'B' }),
    SESSION_BUCKET: {
      async get(path) {
        if (path !== key || meta === null) return null
        const body = JSON.stringify(meta)
        return { size: Buffer.byteLength(body), body: new Response(body).body, json: async () => JSON.parse(body) }
      },
    },
  }
}

test('private ingest accepts only bounded, checksummed DM identifiers under the assigned prefix', async () => {
  let writes = 0
  const bucket = {
    async put(path, raw, options) {
      writes++
      assert.equal(path, key)
      assert.equal(options.httpMetadata.contentType, 'application/json')
      assert.ok(options.sha256 === createHash('sha256').update(raw).digest('hex'))
      assert.equal(options.onlyIf.etagDoesNotMatch, '*')
      return {}
    },
  }
  function upload(body, size = Buffer.byteLength(body)) {
    const headers = {
      'content-length': String(size),
      'x-content-sha256': createHash('sha256').update(body).digest('hex'),
    }
    return ingest(new Request('http://studio-ingest.invalid/' + key, { method: 'PUT', headers, body }), bucket, id)
  }
  const raw = JSON.stringify(target)
  assert.equal((await upload(raw.padEnd(1024))).status, 204)
  for (const bad of [
    raw.padEnd(1025),
    '{',
    JSON.stringify({ ...target, title: 'ignored' }),
    JSON.stringify({ ...target, userId: 9 }),
  ]) {
    assert.equal((await upload(bad)).status, 400)
  }
  assert.equal((await upload(raw.padEnd(1025), 1024)).status, 400)
  assert.equal((await upload(raw, 1)).status, 400)
  assert.equal(writes, 1)
})

test('only exact private progress events pass, and progress cannot boot or contact the recording container', async () => {
  assert.equal((await command(request(), { running: false }, assert.fail)).status, 404)
  assert.equal((await command(request(), { running: true, getTcpPort: assert.fail }, assert.fail)).status, 404)
  for (const invalid of [
    new Request(url),
    request(event(), url + '?a'),
    request(event(), 'https://other.example/progress'),
  ]) {
    assert.equal((await progress(invalid, {}, assert.fail)).status, 404)
  }
  for (const invalid of [
    request('{'),
    request('null'),
    request(event(), url, 'text/plain'),
    request({ id, phase: 'other' }),
    request({ id, phase: ['ready'] }),
    request({ ...event(), channelId }),
    request({ ...event(), id: 'discord-' }),
    request({ ...event(), id: id + '/x' }),
    request({ ...event(), id: id.replace('4111', '1111') }),
    request(JSON.stringify(event()).padEnd(1025)),
  ])
    assert.equal((await progress(invalid, {}, assert.fail)).status, 400)
})

test('all phases preserve the original DM content and replace stale controls with the Studiowick link', async () => {
  const labels = new Set()
  for (const phase of [
    'processing',
    'transcribed',
    'ready',
    'failed',
    'summary_failed',
    'no_speech',
    'transcript_only',
  ]) {
    const calls = []
    const response = await progress(request(event(phase)), env(), async (url, options) => {
      calls.push([url, options])
      return Response.json(calls.length === 1 ? dm : {})
    })
    assert.equal(response.status, 204)
    assert.equal(calls.length, 2)
    assert.equal(calls[0][0], base)
    assert.equal(calls[0][1].method ?? 'GET', 'GET')
    assert.equal(calls[1][0], base + '/messages/' + messageId)
    assert.equal(calls[1][1].method, 'PATCH')
    for (const [, options] of calls) {
      assert.ok(new Headers(options.headers).get('authorization') === 'Bot fixture')
      assert.equal(options.redirect, 'manual')
      assert.ok(options.signal)
    }
    const body = JSON.parse(calls[1][1].body)
    assert.deepEqual(Object.keys(body).sort(), ['allowed_mentions', 'components', 'embeds'])
    assert.deepEqual(body.allowed_mentions, { parse: [] })
    assert.equal(body.embeds.length, 1)
    const embed = body.embeds[0]
    assert.deepEqual(Object.keys(embed).sort(), ['color', 'title', 'url'])
    assert.equal(embed.url, 'https://studio.example.com/#/sessions/' + id)
    assert.deepEqual(body.components, [
      { type: 1, components: [{ type: 2, style: 5, label: 'Open in Studiowick', url: embed.url }] },
    ])
    assert.equal(/ready/i.test(embed.title), phase === 'ready')
    assert.equal(embed.color === 0x3eb489, phase === 'ready')
    if (phase === 'transcribed') {
      assert.equal(embed.color, 0xe7a34b)
      assert.match(embed.title, /Preparing summary/)
    }
    if (phase.endsWith('failed')) assert.equal(embed.color, 0xd84949)
    labels.add(embed.title)
  }
  assert.equal(labels.size, 7)
})

test('absent, invalid and unregistered metadata are silent no-ops before contacting Discord', async () => {
  let calls = 0
  for (const settings of [
    {},
    env(null),
    { ...env(), DISCORD_BOT_TOKEN: '' },
    { ...env(), SESSION_BUCKET: undefined },
    env({ ...target, userId: '7'.repeat(18) }),
    env({ ...target, extra: true }),
    env({ ...target, channelId: '9'.repeat(20) }),
    env({ ...target, messageId: '../messages' }),
    env({ ...target, userId: '1'.repeat(1025) }),
  ]) {
    const response = await progress(request(), settings, async () => {
      calls++
    })
    assert.equal(response.status, 204)
  }
  assert.equal(calls, 0)
})

test('rejects guild, group, missing or mismatched DM recipients before editing', async () => {
  for (const channel of [
    { ...dm, type: 0 },
    { ...dm, type: 3 },
    { ...dm, guild_id: userId },
    { ...dm, id: userId },
    { ...dm, recipients: [] },
    { ...dm, recipients: [{ id: messageId }] },
    { ...dm, recipients: [...dm.recipients, { id: messageId }] },
  ]) {
    let calls = 0
    const response = await progress(request(), env(), async () => {
      calls++
      return Response.json(channel)
    })
    assert.equal(response.status, 204)
    assert.equal(calls, 1)
  }
})

test('provider errors and redirects yield empty responses without forwarding provider details', async () => {
  for (const failAt of [1, 2]) {
    for (const status of [0, 302, 403, 429, 500]) {
      let calls = 0
      const response = await progress(request(), env(), async () => {
        if (++calls !== failAt) return Response.json(dm)
        if (!status) throw Error('fixture')
        return new Response('fixture', { status, headers: { 'x-test': 'fixture' } })
      })
      assert.equal(calls, failAt)
      assert.equal(response.status, 502)
      assert.ok(!response.body && !response.headers.has('x-test'))
    }
  }
})
