import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { test } from 'node:test'
import { verifyInteraction } from './verify.ts'

const keys = generateKeyPairSync('ed25519')
const applicationId = '1'.repeat(18)
const userId = '2'.repeat(18)
const guildId = '3'.repeat(18)
const channelId = '4'.repeat(18)
const dmId = '5'.repeat(18)
const messageId = '6'.repeat(18)
const other = '7'.repeat(18)
const id = '8'.repeat(18)
const token = 'fixture-opaque:example/only'
const createdTimestamp = 1_800_000_000_000
const url = 'https://recorder/interactions'
const env = {
  DISCORD_PUBLIC_KEY: Buffer.from(keys.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex'),
  DISCORD_APPLICATION_ID: applicationId,
  DISCORD_GUILD_ID: guildId,
  DISCORD_VOICE_CHANNEL_ID: channelId,
  RECORDER_SPEAKERS: JSON.stringify({ [userId]: 'A', ['9'.repeat(18)]: 'B' }),
}
const context = {
  id,
  token,
  application_id: applicationId,
  guild_id: guildId,
  channel_id: channelId,
  channel: { id: channelId, type: 2 },
  member: { user: { id: userId }, roles: [] },
  context: 0,
}
const start = { ...context, type: 2, data: { type: 1, name: 'start', guild_id: guildId } }
const customId = 'studio:stop:discord-11111111-1111-4111-b111-111111111111'
const button = {
  type: 3,
  message: { id: messageId, content: 'private' },
  data: { component_type: 2, custom_id: customId },
}
const dm = {
  ...button,
  id,
  token,
  application_id: applicationId,
  channel_id: dmId,
  channel: { id: dmId, type: 1 },
  context: 1,
  user: { id: userId },
}
const normalized = { id, token, applicationId, guildId, channelId, userId, createdTimestamp }

function signed(input, { timestamp = String(createdTimestamp / 1000), body, path = url } = {}) {
  const raw = typeof input === 'string' ? input : JSON.stringify(input)
  const signature = sign(null, Buffer.from(timestamp + raw), keys.privateKey)
  return new Request(path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'x-signature-timestamp': timestamp,
      'x-signature-ed25519': signature.toString('hex'),
    },
    body: body ?? raw,
  })
}
const verify = (req, settings = env) => verifyInteraction(req, settings, createdTimestamp + 500)

test('only correctly signed POSTs get PONG, even without a roster', async () => {
  const ping = { type: 1 }
  const response = await verify(signed(ping), { ...env, RECORDER_SPEAKERS: '' })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.match(response.headers.get('content-type'), /^application\/json/)
  assert.deepEqual(await response.json(), ping)
  for (const bad of [
    new Request(url),
    signed(ping, { path: url + '?start' }),
    signed(ping, { path: 'https://recorder/wake' }),
  ]) {
    assert.equal((await verify(bad)).status, 404)
  }
  assert.equal((await verify(signed({ ...ping, application_id: other }))).status, 401)
  assert.equal((await verify(signed(ping), { ...env, DISCORD_PUBLIC_KEY: 'bad' })).status, 401)
})

test('verify exact raw bytes and timestamp before decoding JSON or accepting a command', async () => {
  const body = JSON.stringify(start, null, 2)
  assert.equal((await verify(signed(body))).kind, 'start')
  for (const req of [
    signed(body, { body: JSON.stringify(start) }),
    signed(body, { body: '{' }),
    signed(body, { timestamp: String(createdTimestamp / 1000 - 61) }),
    signed(body, { timestamp: String(createdTimestamp / 1000 + 61) }),
    signed(body, { timestamp: 'invalid' }),
    new Request(url, { method: 'POST', body }),
  ]) {
    const response = await verify(req)
    assert.equal(response.status, 401)
    assert.equal(response.body, null)
  }
  for (const [name, value] of [
    ['x-signature-timestamp', String(createdTimestamp / 1000 + 1)],
    ['x-signature-ed25519', '0'.repeat(128)],
  ]) {
    const req = signed(body)
    req.headers.set(name, value)
    assert.equal((await verify(req)).status, 401)
  }
  assert.equal((await verify(signed('{'))).status, 400)
})

test('body limit covers actual bytes even with no or incorrect Content-Length', async () => {
  const exact = JSON.stringify(start).padEnd(65536)
  assert.equal((await verify(signed(exact))).kind, 'start')
  for (const size of [null, '1', '65537']) {
    const req = signed(exact + ' ')
    if (size) req.headers.set('content-length', size)
    assert.equal((await verify(req)).status, 413)
  }
})

test('enrolled commands retain the optional title and discard unrelated metadata', async () => {
  const title = 'Review · 例'
  const options = [{ name: 'title', type: 3, value: title }]
  assert.deepEqual(await verify(signed(start)), { ...normalized, kind: 'start' })
  assert.deepEqual(await verify(signed({ ...start, data: { ...start.data, options } })), {
    ...normalized,
    kind: 'start',
    title,
  })
  assert.deepEqual(await verify(signed({ ...start, data: { name: 'stop', type: 1 } })), {
    ...normalized,
    kind: 'stop',
  })
})

test('Stop is only accepted in the configured voice channel, never in a DM', async () => {
  const card = { kind: 'button', customId, messageId }
  assert.equal((await (await verify(signed(dm))).json()).data.flags, 64)
  assert.deepEqual(await verify(signed({ ...context, ...button })), { ...normalized, ...card })
})

test('guest stop requests reach the bot for a live membership check only in the configured channel', async () => {
  const member = { user: { id: other } }
  const guest = { ...normalized, userId: other }
  const stop = { ...start, member, data: { type: 1, name: 'stop' } }
  const click = { ...context, ...button, member }
  assert.deepEqual(await verify(signed(stop)), { ...guest, kind: 'guestStop' })
  assert.deepEqual(await verify(signed(click)), { ...guest, kind: 'button', customId, messageId })
  for (const input of [stop, click]) {
    for (const patch of [
      { guild_id: other },
      { channel_id: other, channel: { id: other, type: 2 } },
      { member: { user: { id: other, bot: true } } },
    ]) {
      const response = await verify(signed({ ...input, ...patch }))
      assert.equal((await response.json()).data.flags, 64)
    }
  }
})

test('confirmation and cancellation buttons are restricted to the enrolled voice chat', async () => {
  for (const kind of ['confirm', 'cancel']) {
    const customId = 'studio:' + kind + ':11111111-1111-4111-b111-111111111111'
    const data = { component_type: 2, custom_id: customId }
    const event = { ...context, ...button, data }
    assert.deepEqual(await verify(signed(event)), { ...normalized, kind, customId, messageId })
    for (const invalid of [
      { ...dm, data },
      { ...event, guild_id: other },
      { ...event, channel_id: other, channel: { id: other, type: 2 } },
      { ...event, member: { user: { id: other } } },
      { ...event, message: {} },
      { ...event, data: { ...data, custom_id: customId.replace('-4111-', '-1111-') } },
      { ...event, data: { ...data, custom_id: customId.replace(':1111', ':discord-1111') } },
    ]) {
      const response = await verify(signed(invalid))
      assert.equal((await response.json()).data.flags, 64)
    }
  }
})

test('signed out-of-scope commands, cards and malformed payloads receive only a private denial', async () => {
  const rejected = [
    { ...start, guild_id: other },
    { ...start, channel_id: other, channel: { id: other, type: 2 } },
    { ...start, member: { user: { id: other } } },
    { ...start, member: { user: { id: userId, bot: true } } },
    { ...start, user: { id: other } },
    { ...start, data: { ...start.data, guild_id: other } },
    { ...start, data: { ...start.data, name: 'wake' } },
    { ...start, data: { ...start.data, type: 2 } },
    { ...start, data: { ...start.data, options: [{ type: 3, name: 'title', value: 'x'.repeat(141) }] } },
    { ...start, token: '' },
    { ...start, token: 'a'.repeat(1025) },
    { ...start, id: '9'.repeat(20) },
    { ...dm, type: 2, data: start.data },
    { ...dm, context: 2 },
    { ...dm, channel: { id: dmId, type: 3 } },
    { ...dm, user: { id: other } },
    { ...context, ...button, message: {} },
    { ...context, ...button, data: { ...button.data, component_type: 3 } },
    { ...context, ...button, data: { ...button.data, custom_id: customId + '/invalid' } },
    { ...context, ...button, data: { ...button.data, custom_id: customId.replace('-4111-', '-1111-') } },
    { ...button, ...context, channel_id: other, channel: undefined },
  ]
  for (const event of rejected) {
    const response = await verify(signed(event))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.type, 4)
    assert.equal(body.data.flags, 64)
    assert.ok(!JSON.stringify(body).includes(token))
  }
  assert.equal((await verify(signed({ ...start, application_id: other }))).status, 401)
  assert.equal((await verify(signed(start), { ...env, RECORDER_SPEAKERS: '{' })).status, 200)
})

test('signed guest consent passes to the bot for a live roster and message check', async () => {
  for (const kind of ['agree', 'decline']) {
    const customId = 'studio:' + kind + ':11111111-1111-4111-b111-111111111111'
    const data = { component_type: 2, custom_id: customId }
    const event = { ...context, ...button, member: { user: { id: other } }, data }
    assert.deepEqual(await verify(signed(event)), {
      ...normalized,
      userId: other,
      kind: 'button',
      customId,
      messageId,
    })
    const rejection = await verify(signed({ ...event, channel_id: other }))
    assert.equal((await rejection.json()).data.flags, 64)
  }
})
