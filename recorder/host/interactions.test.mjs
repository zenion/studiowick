import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate as flush } from 'node:timers/promises'
import { claim, edit, Interactions } from './interactions.ts'

const userId = '100000000000000001',
  other = '100000000000000002',
  messageId = '300000000000000002'
const start = {
  kind: 'start',
  id: '400000000000000001',
  applicationId: '200000000000000001',
  token: 'first',
  userId,
  channelId: '300000000000000001',
  guildId: '500000000000000001',
  title: 'Gathering',
  createdTimestamp: 1_800_000_000_000,
}
function fixture(overrides = {}) {
  const edits = [],
    commands = [],
    work = []
  let now = start.createdTimestamp,
    wakes = 0,
    running = false
  let expire
  const handler = new Interactions({
    running: () => running,
    wake: async () => {
      wakes++
      running = true
    },
    status: async () => 'ready',
    attendance: async () => [userId, other],
    dispatch: async (command) => {
      commands.push(command)
      return true
    },
    edit: async (event, body) => {
      edits.push({ event, body })
      return messageId
    },
    background: (task) => work.push(task),
    now: () => now,
    delay: async (ms, signal) => {
      if (ms < 10_000) {
        now += ms
        return
      }
      await new Promise((resolve) => {
        expire = () => {
          now += ms
          resolve()
        }
        signal.addEventListener('abort', resolve, { once: true })
      })
    },
    ...overrides,
  })
  const send = (event) => handler.receive(event)
  const click = (kind, patch = {}) => {
    const buttons = edits[0].body.components[0].components
    const customId = buttons.find((x) => x.custom_id.startsWith('studio:' + kind + ':')).custom_id
    const { title, ...base } = start
    return send({
      ...base,
      id: '400000000000000002',
      token: 'click',
      kind,
      customId,
      messageId,
      createdTimestamp: now,
      ...patch,
    })
  }
  return {
    handler,
    edits,
    commands,
    send,
    click,
    drain: () => Promise.all(work),
    expire: () => expire(),
    wakes: () => wakes,
  }
}

test('cold /start immediately returns a private cancel card, waits through boot and never captures automatically', async () => {
  let polls = 0
  const f = fixture({ status: async () => (++polls === 3 ? 'ready' : 'starting') })
  const ack = f.send(start)
  assert.equal(ack.type, 4)
  assert.equal(ack.data.flags, 64)
  assert.deepEqual(
    ack.data.components[0].components.map((x) => x.label),
    ['Cancel'],
  )
  assert.equal(f.wakes(), 0)
  assert.match(f.send(start).data.content, /pending/)
  await flush()
  assert.equal(f.wakes(), 1)
  assert.equal(polls, 3)
  const ready = f.edits[0].body
  assert.deepEqual(
    ready.components[0].components.map((x) => x.label),
    ['Request consent', 'Cancel'],
  )
  assert.ok(ready.content.includes(other))
  assert.match(ready.content, /A new arrival stops the recording/)
  assert.deepEqual(ready.allowed_mentions.parse, [])
  assert.equal(f.commands.length, 0)
  for (const patch of [
    { userId: other },
    { messageId: '300000000000000009' },
    { channelId: 'x' },
    { customId: 'studio:confirm:old' },
  ])
    assert.equal(f.click('confirm', patch).type, 4)
  assert.equal(f.commands.length, 0)
  const response = f.click('confirm')
  assert.equal(response.type, 7)
  assert.deepEqual(response.data.components, [])
  assert.equal(f.click('confirm').type, 4)
  await f.drain()
  assert.deepEqual(f.commands, [
    {
      ...start,
      id: '400000000000000002',
      createdTimestamp: start.createdTimestamp + 3450,
      token: 'click',
      expectedIds: [userId, other],
    },
  ])
  assert.equal(f.edits.length, 1)
  assert.equal(f.handler.busy, false)
})

test('cancel, slash stop and expired cards cannot start recording, including after a later wake', async () => {
  for (const kind of ['cancel', 'stop', 'expire']) {
    const f = fixture()
    f.send(start)
    await flush()
    if (kind === 'expire') f.expire()
    else if (kind === 'stop') f.send({ ...start, kind: 'stop' })
    else assert.equal(f.click('cancel').type, 7)
    await f.drain()
    assert.equal(f.handler.busy, false)
    assert.equal(f.click('confirm').type, 4)
    f.send(start)
    await flush()
    assert.equal(f.click('confirm').type, 4)
    f.expire()
    await f.drain()
    assert.equal(f.commands.length, 0)
    assert.match(f.edits.at(-1).body.content, /expired/)
  }
})

test('/stop while the container is still starting cancels locally without sending a voice command', async () => {
  let resume
  const f = fixture({
    status: () =>
      new Promise((resolve) => {
        resume = resolve
      }),
  })
  f.send(start)
  await flush()
  assert.match(f.send({ ...start, kind: 'stop' }).data.content, /cancelled/)
  resume('ready')
  await f.drain()
  assert.equal(f.handler.busy, false)
  assert.equal(f.commands.length, 0)
  assert.deepEqual(f.edits[0].body.components, [])
})

test('the initial cancel button wins before boot and a valid stop never wakes the recorder', async () => {
  const f = fixture()
  const ack = f.send(start)
  const customId = ack.data.components[0].components[0].custom_id
  const cancel = { ...start, kind: 'cancel', customId, messageId }
  assert.equal(f.send({ ...cancel, userId: other }).type, 4)
  assert.equal(f.send(cancel).type, 7)
  for (const kind of ['button', 'stop']) assert.equal(f.send({ ...start, kind }).type, 4)
  await f.drain()
  assert.equal(f.wakes(), 0)
  assert.equal(f.edits.length, 0)
  assert.equal(f.commands.length, 0)
})

test('guests can stop a live recording without cancelling a pending start', async () => {
  const f = fixture()
  const guest = { ...start, kind: 'guestStop', userId: other, title: undefined }
  f.send(start)
  assert.match(f.send(guest).data.content, /No active recording/)
  await flush()
  assert.match(f.send(guest).data.content, /No active recording/)
  assert.equal(f.commands.length, 0)
  assert.equal(f.click('confirm').type, 7)
  assert.equal(f.send(guest).type, 5)
  await f.drain()
  assert.deepEqual(
    f.commands.map((command) => command.kind),
    ['start', 'stop'],
  )
  assert.equal(f.commands[1].userId, other)
})

test('a lone requester can ask for a solo recording', async () => {
  for (const title of [undefined, 'Solo test']) {
    const f = fixture({ attendance: async () => [userId] })
    f.send({ ...start, title })
    await flush()
    const ready = f.edits[0].body
    assert.match(ready.content, /shared session archive/)
    assert.match(ready.content, /A new arrival stops the recording/)
    assert.equal(ready.components[0].components[0].label, 'Request consent')
    assert.equal(f.commands.length, 0)
    assert.equal(f.click('confirm', { userId: other }).type, 4)
    assert.equal(f.click('confirm').type, 7)
    await f.drain()
    assert.equal(f.commands.length, 1)
    assert.equal(f.commands[0].title, title)
    assert.deepEqual(f.commands[0].expectedIds, [userId])
  }
})

test('attendance failures distinguish an absent requester from an unavailable or oversized group', async () => {
  for (const [ids, message] of [
    [null, /at most 12/],
    [[other], /Join the private voice channel/],
  ]) {
    const f = fixture({ attendance: async () => ids })
    f.send(start)
    await f.drain()
    assert.match(f.edits[0].body.content, message)
    assert.doesNotMatch(f.edits[0].body.content, /enrolled/)
  }
})

test('only an eligible group with the initiator gets confirmation, and boot failures never dispatch', async () => {
  for (const overrides of [
    ...[null, [], [other], [other, other]].map((ids) => ({ attendance: async () => ids })),
    ...['blocked', 'failed', 'recording', 'saving', 'starting'].map((state) => ({ status: async () => state })),
    {
      wake: async () => {
        throw Error('no host')
      },
    },
  ]) {
    const f = fixture(overrides)
    f.send(start)
    await f.drain()
    assert.equal(f.edits.length, 1)
    assert.deepEqual(f.edits[0].body.components, [])
    assert.equal(f.commands.length, 0)
    assert.equal(f.handler.busy, false)
  }
})

test('losing the confirmation edit disarms the request and never calls the voice relay', async () => {
  const f = fixture({ edit: async () => undefined })
  f.send(start)
  await f.drain()
  assert.equal(f.handler.busy, false)
  assert.equal(f.commands.length, 0)
})

test('stop after confirmation reaches the running bot after the start handoff, even during dispatch', async () => {
  const events = []
  let complete
  const f = fixture({
    dispatch: async (input) => {
      if (input.kind === 'start')
        await new Promise((resolve) => {
          complete = resolve
        })
      events.push(input.kind)
      return true
    },
  })
  f.send(start)
  await flush()
  f.click('confirm')
  assert.equal(f.send({ ...start, kind: 'stop' }).type, 5)
  assert.equal(f.send({ ...start, kind: 'button' }).type, 6)
  await flush()
  assert.deepEqual(events, [])
  complete()
  await f.drain()
  assert.deepEqual(events, ['start', 'stop', 'button'])
  assert.equal(f.wakes(), 1)
})

test('only replay IDs persist in SQLite and expire after the signature window', () => {
  const db = new DatabaseSync(':memory:')
  const sql = {
    exec(query, ...args) {
      const rows = db.prepare(query).all(...args)
      return { toArray: () => rows }
    },
  }
  assert.equal(claim(sql, start.id, 0), true)
  assert.equal(claim(sql, start.id, 121_000), false)
  assert.equal(claim(sql, other, 301_000), true)
  assert.deepEqual({ ...db.prepare('SELECT * FROM interactions').get() }, { id: other, seen: 301_000 })
  db.close()
})

test('private edits target the original Discord response, reject redirects and keep failures private', async () => {
  const event = { ...start, token: 'a:/b' }
  const calls = []
  const result = await edit(event, { content: 'hi' }, async (url, options) => {
    calls.push({ url, options })
    return Response.json({ id: messageId })
  })
  assert.equal(result, messageId)
  assert.equal(
    calls[0].url,
    'https://discord.com/api/v10/webhooks/' + event.applicationId + '/a%3A%2Fb/messages/@original',
  )
  assert.equal(calls[0].options.method, 'PATCH')
  assert.equal(calls[0].options.redirect, 'manual')
  assert.equal(await edit(event, {}, async () => new Response(null, { status: 302 })), undefined)
})
