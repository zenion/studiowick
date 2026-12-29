import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import { ButtonStyle, ChannelType, MessageFlags } from 'discord.js'
import { controls, roster, sameParticipants } from '../config.mjs'
import { createHostServer } from '../hosted.mjs'
import { hostedInteractions, recordingNotice } from '../interactions.mjs'
import { isStopButton, startCard } from '../status.mjs'

const applicationId = '111111111111111111'
const guildId = '222222222222222222'
const channelId = '333333333333333333'
const userId = '444444444444444444'
const other = '555555555555555555'
const guest = '123456789123456789'
const dm = '666666666666666666'
const messageId = '777777777777777777'
const noticeId = '777777777777777778'
const sessionId = 'discord-11111111-1111-4111-a111-111111111111'
const session = { id: sessionId, elapsed: () => 0 }
const destination = 'Cloud upload and AI transcription are enabled.'
const enrolled = roster(JSON.stringify({ [userId]: 'member1', [other]: 'member2' }))
const policy = controls(guildId, channelId, enrolled)
const base = { id: '888888888888888888', applicationId, userId, token: 'test/+:#', createdTimestamp: 1_000_000 }
const start = { ...base, kind: 'start', guildId, channelId, title: 'A test', expectedIds: [other, userId] }
const button = {
  ...base,
  id: '999999999999999999',
  kind: 'button',
  channelId: dm,
  messageId,
  customId: 'studio:stop:' + sessionId,
}

function setup() {
  const events = []
  const publicMessages = []
  const privateMessages = []
  const channel = {
    type: ChannelType.GuildVoice,
    async send(content) {
      publicMessages.push(content)
      return { id: noticeId, edit: async (text) => publicMessages.push(text) }
    },
  }
  const guild = { channels: { cache: new Map([[channelId, channel]]) } }
  const request = (method) => async (path, options) => {
    privateMessages.push({ method, path, body: options.body })
    return { id: messageId }
  }
  const client = {
    isReady: () => true,
    user: { id: applicationId },
    application: { id: applicationId },
    guilds: { cache: new Map([[guildId, guild]]) },
    users: {
      async send() {
        throw Error('DM unavailable')
      },
    },
    rest: { patch: request('PATCH'), post: request('POST'), delete: request('DELETE') },
    options: { jsonTransformer: (value) => value, allowedMentions: { parse: [] } },
  }
  const dispatch = hostedInteractions(
    client,
    policy,
    async (event) => events.push(event),
    () => base.createdTimestamp,
  )
  return { client, events, dispatch, publicMessages, privateMessages }
}

test('private attendance is read-only and only a valid confirmed POST dispatches once', async (t) => {
  const { dispatch, events, client } = setup()
  let ids
  const server = createHostServer(
    () => 'ready',
    assert.fail,
    dispatch,
    () => ids,
  )
  server.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port
  const post = (body, type = 'application/json') =>
    fetch(url + '/interaction', {
      method: 'POST',
      headers: { 'content-type': type },
      body,
    })
  assert.equal((await fetch(url + '/attendance')).status, 503)
  for (ids of [null, [], start.expectedIds]) {
    const result = await fetch(url + '/attendance')
    assert.equal(result.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await result.json(), { ids })
  }
  assert.equal((await fetch(url + '/interaction')).status, 404)
  assert.equal((await post('{}', 'text/plain')).status, 400)
  assert.equal((await post('{')).status, 400)
  assert.equal((await post(' '.repeat(8193) + JSON.stringify(start))).status, 400)
  assert.equal((await post(JSON.stringify({ ...start, expectedIds: undefined }))).status, 400)
  client.isReady = () => false
  assert.equal((await post(JSON.stringify(start))).status, 503)
  assert.equal(events.length, 0)
  client.isReady = () => true
  for (let n = 0; n < 2; n++) {
    const response = await post(JSON.stringify(start))
    assert.equal(response.status, 202)
    assert.equal(await response.text(), '')
  }
  assert.equal(events.length, 1)
  assert.equal(events[0].options.getString('title'), start.title)
  assert.ok(sameParticipants(enrolled, events[0].expectedIds))
  for (const changed of [
    null,
    [],
    enrolled.slice(1),
    [...enrolled, { discordId: dm }],
    [enrolled[0], { discordId: dm }],
  ]) {
    assert.ok(!sameParticipants(changed, events[0].expectedIds))
  }
})

test('solo confirmation must match the enrolled requester alone, even if another member joins', () => {
  const { dispatch, events } = setup()
  assert.equal(dispatch({ ...start, expectedIds: [] }), 400)
  assert.equal(dispatch({ ...start, expectedIds: [other] }), 400)
  assert.equal(dispatch({ ...start, expectedIds: [userId] }), 202)
  assert.ok(sameParticipants([enrolled[0]], events[0].expectedIds))
  assert.ok(!sameParticipants(enrolled, events[0].expectedIds))
  const present = policy.attendance(
    [
      { id: userId, channelId },
      { id: other, channelId },
    ],
    applicationId,
    [enrolled[0]],
  )
  assert.ok(!sameParticipants(present, events[0].expectedIds))
})

test('relay accepts a confirmed guest while reserving starts for enrolled requesters', () => {
  const { dispatch, events } = setup()
  const expectedIds = [userId, guest]
  assert.equal(dispatch({ ...start, expectedIds, userId: guest }), 400)
  assert.equal(dispatch({ ...start, expectedIds }), 202)
  assert.deepEqual(events[0].expectedIds, expectedIds)
  const stop = { ...base, kind: 'stop', id: '123456789012345678', userId: guest, channelId, guildId }
  assert.equal(dispatch({ ...stop, channelId: dm }), 400)
  assert.equal(dispatch({ ...stop, guildId: other }), 400)
  assert.equal(dispatch(stop), 202)
  assert.equal(events[1].commandName, 'stop')
  assert.equal(events[1].user.id, guest)
})

test('relay rejects stale, misrouted, unenrolled and malformed starts before command dispatch', () => {
  const { client, dispatch, events } = setup()
  for (const bad of [
    { applicationId: other },
    { guildId: other },
    { channelId: other },
    { userId: dm },
    { createdTimestamp: base.createdTimestamp - 100_001 },
    { createdTimestamp: base.createdTimestamp + 6_000 },
    { expectedIds: [userId, userId] },
    { expectedIds: [other] },
    { kind: 'wake' },
    { token: '' },
    { extra: true },
  ])
    assert.equal(dispatch({ ...start, ...bad }), 400)
  assert.equal(dispatch({ ...button, userId: dm }), 400)
  client.application.id = other
  assert.equal(dispatch(start), 400)
  assert.equal(events.length, 0)
})

test('confirmed starts use one visible Stop button scoped to the exact message and participants', async () => {
  const { dispatch, events, publicMessages, privateMessages } = setup()
  assert.equal(dispatch(start), 202)
  const notice = await recordingNotice(events[0], enrolled, destination)
  assert.equal(dispatch({ ...button, channelId, guildId, messageId: noticeId, userId: other }), 202)
  const click = events[1]
  assert.ok(!notice.accepts(click))
  await notice.recording(session)
  assert.ok(notice.accepts(click))
  assert.ok(notice.accepts({ ...click, user: { id: userId } }))
  for (const wrong of [
    { guildId: undefined },
    { guildId: dm },
    { channelId: dm },
    { message: { id: messageId } },
    { user: { id: 'stranger' } },
    { customId: button.customId + '0' },
  ])
    assert.ok(!notice.accepts({ ...click, ...wrong }))
  assert.match(publicMessages[0].content, /Preparing to record 2 participants/)
  assert.equal(
    publicMessages[1].content,
    '🔴 **Recording** · `00:00:00` · 2 participants\n-# A new arrival stops the recording. ' + destination,
  )
  assert.ok(isStopButton(click))
  const control = publicMessages[1].components[0].components[0]
  assert.equal(control.style, ButtonStyle.Danger)
  assert.equal(control.label, 'Stop recording')
  assert.equal(control.custom_id, button.customId)
  assert.equal(control.url, undefined)
  assert.doesNotMatch(JSON.stringify(publicMessages), /A test|https:|member1|member2/)
  await notice.stopped('Saving')
  assert.ok(!notice.accepts(click))
  assert.deepEqual(publicMessages.at(-1).components, [])
  assert.equal(dispatch({ ...base, id: '100000000000000000', kind: 'stop', channelId, guildId }), 202)
  await events[2].reply({ content: 'Stopped' })
  assert.deepEqual(
    privateMessages.map((m) => m.method),
    ['DELETE', 'PATCH'],
  )
  assert.equal(
    privateMessages[0].path,
    '/webhooks/' + applicationId + '/' + encodeURIComponent(base.token) + '/messages/%40original',
  )
  assert.equal(privateMessages[1].body.content, 'Stopped')
  assert.deepEqual(privateMessages[1].body.components, [])
  events[0].channel.send = async () => {
    throw Error('Cannot announce')
  }
  await assert.rejects(recordingNotice(events[0], enrolled, 'Preparing'), /Cannot announce/)
})

test('late guests can use Stop immediately, and the timer coalesces attendance changes', async () => {
  const { dispatch, events, publicMessages } = setup()
  dispatch({ ...start, expectedIds: [userId] })
  const notice = await recordingNotice(events[0], [enrolled[0]], destination)
  const visitor = { discordId: guest, name: 'Guest' }
  const pair = [enrolled[0], visitor]
  assert.equal(dispatch({ ...button, channelId, guildId, messageId: noticeId, userId: guest }), 202)
  const click = events[1]
  let ms = 0
  notice.participants(enrolled)
  await notice.recording({ ...session, elapsed: () => ms })
  assert.match(publicMessages[1].content, /2 participants/)
  assert.ok(!notice.accepts(click))
  notice.participants(pair)
  assert.ok(notice.accepts(click))
  notice.participants([enrolled[0]])
  notice.participants(pair)
  notice.participants([enrolled[0]])
  assert.ok(notice.accepts(click))
  notice.tick()
  await setImmediate()
  assert.equal(publicMessages.length, 2)
  ms = 1000
  notice.tick()
  await setImmediate()
  assert.equal(publicMessages.length, 3)
  assert.match(publicMessages[2].content, /1 participant\n/)
  assert.doesNotMatch(JSON.stringify(publicMessages), /Guest|member1|member2/)
  await notice.stopped('Stopped')
  notice.participants(pair)
  assert.ok(!notice.accepts(click))
})

test('a slow channel edit cannot restore a closed Stop button or admit an absent enrolled user', async () => {
  const { events, dispatch, publicMessages, privateMessages } = setup()
  dispatch({ ...start, expectedIds: [userId] })
  dispatch({ ...button, channelId, guildId, messageId: noticeId })
  const gate = Promise.withResolvers()
  events[0].channel.send = async () => ({
    id: noticeId,
    async edit(content) {
      if (content.components.length) await gate.promise
      publicMessages.push(content)
    },
  })
  const notice = await recordingNotice(events[0], [enrolled[0]], destination)
  const live = notice.recording(session)
  await setImmediate()
  assert.deepEqual(privateMessages, [])
  assert.ok(notice.accepts(events[1]))
  assert.ok(!notice.accepts({ ...events[1], user: { id: other } }))
  const saving = notice.stopped('Saving')
  assert.ok(!notice.accepts(events[1]))
  const stopped = notice.stopped('Stopped')
  assert.equal(publicMessages.length, 0)
  gate.resolve()
  await Promise.all([live, saving, stopped])
  await notice.recording(session)
  assert.match(publicMessages[0].content, /Recording/)
  assert.deepEqual(
    publicMessages.map((m) => m.components.length),
    [1, 0, 0],
  )
  assert.deepEqual(
    publicMessages.slice(1).map((m) => m.content),
    ['Saving', 'Stopped'],
  )
  assert.deepEqual(
    privateMessages.map((m) => m.method),
    ['DELETE'],
  )
})

test('one shared timer stays active on long calls, then one private DM follows the upload', async () => {
  const { client, events, dispatch, publicMessages, privateMessages } = setup()
  const messages = []
  client.users.send = async (recipient, body) => {
    assert.equal(recipient, userId)
    messages.push(body)
    return { id: messageId, channelId: dm, edit: async (body) => messages.push(body) }
  }
  dispatch({ ...start, expectedIds: [userId] })
  let ms = 0
  const live = { ...session, elapsed: () => ms }
  const notice = await recordingNotice(events[0], [enrolled[0]], destination)
  const card = startCard(events[0], live, start.title, 'https://studio.example.com')
  await notice.recording(live)
  ms = 14_999
  notice.tick()
  await setImmediate()
  assert.equal(publicMessages.length, 2)
  assert.match(publicMessages[1].content, /1 participant\n/)
  ms = 15_000
  notice.tick()
  notice.tick()
  await setImmediate()
  ms = 3_661_000
  notice.tick()
  await setImmediate()
  assert.equal(publicMessages.length, 4)
  assert.match(publicMessages[2].content, /Recording.*00:00:15/)
  assert.match(publicMessages[3].content, /Recording.*01:01:01/)
  assert.deepEqual(messages, [])
  assert.deepEqual(
    privateMessages.map((m) => m.method),
    ['DELETE'],
  )
  assert.equal(dispatch(button), 400)
  assert.equal(dispatch({ ...button, guildId, channelId }), 202)
  assert.ok(!notice.accepts(events[1]))
  await events[1].reply({ content: 'Inactive' })
  assert.equal(privateMessages[1].method, 'POST')
  assert.equal(privateMessages[1].body.flags, MessageFlags.Ephemeral)
  assert.equal(dispatch({ ...button, guildId, channelId, id: '100000000000000000', messageId: noticeId }), 202)
  assert.ok(notice.accepts(events[2]))
  await notice.stopped('Saving')
  await card.update('saving')
  await card.processing(ms, (_, bytes) =>
    assert.deepEqual(JSON.parse(bytes), { userId, channelId: dm, messageId }),
  )
  ms += 60_000
  notice.tick()
  notice.update('reconnecting')
  await setImmediate()
  assert.equal(publicMessages.length, 5)
  assert.deepEqual(publicMessages.at(-1).components, [])
  assert.doesNotMatch(JSON.stringify(publicMessages), /A test|https:|member1|member2/)
  assert.equal(messages.length, 2)
  assert.equal(messages[1].components[0].components[0].label, 'Open in Studiowick')
})

test('failure to publish the shared control leaves confirmation available for an error reply', async () => {
  const { events, dispatch, privateMessages } = setup()
  dispatch(start)
  events[0].channel.send = async () => ({
    id: noticeId,
    edit: async () => {
      throw Error('Unavailable')
    },
  })
  const notice = await recordingNotice(events[0], enrolled, destination)
  await assert.rejects(notice.recording(session), /Unavailable/)
  assert.deepEqual(privateMessages, [])
})

test('a delayed or failed dismissal never blocks Stop or installs a private Stop button', async () => {
  const { client, events, dispatch, publicMessages, privateMessages } = setup()
  const gate = Promise.withResolvers()
  client.rest.delete = () => gate.promise
  dispatch(start)
  const notice = await recordingNotice(events[0], enrolled, destination)
  await notice.recording(session)
  notice.update('reconnecting')
  notice.update('warning')
  notice.update('recording')
  await notice.stopped('Stopped')
  assert.match(publicMessages[2].content, /Reconnecting/)
  assert.match(publicMessages[4].content, /upload errors/)
  assert.deepEqual(publicMessages.at(-1).components, [])
  gate.reject(Error('Denied'))
  await setImmediate()
  assert.deepEqual(
    privateMessages.map((m) => m.method),
    ['PATCH'],
  )
  assert.deepEqual(privateMessages[0].body.components, [])
})

test('local Gateway starts acknowledge privately and use an ordinary editable channel message', async () => {
  const { dispatch, events, publicMessages } = setup()
  dispatch(start)
  const replies = []
  const notice = await recordingNotice(
    {
      ...events[0],
      deferred: false,
      reply: async (data) => replies.push(data),
    },
    enrolled,
    destination,
  )
  assert.equal(replies[0].flags, MessageFlags.Ephemeral)
  await notice.recording(session)
  await notice.stopped('Stopped')
  assert.match(publicMessages[0].content, /Preparing/)
  assert.equal(publicMessages[2].content, 'Stopped')
  assert.equal(publicMessages[1].components[0].components[0].custom_id, button.customId)
  assert.deepEqual(publicMessages[2].components, [])
})

test('hosted delivery preserves the guest ID and consent controls', () => {
  for (const kind of ['agree', 'decline']) {
    const { dispatch, events } = setup()
    const customId = 'studio:' + kind + ':11111111-1111-4111-b111-111111111111'
    assert.equal(dispatch({ ...button, channelId, guildId, userId: guest, customId }), 202)
    assert.equal(events[0].user.id, guest)
    assert.equal(events[0].customId, customId)
    assert.equal(events[0].message.id, messageId)
  }
})
