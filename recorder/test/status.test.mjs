import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { ButtonStyle, MessageFlags } from 'discord.js'
import { elapsedTime, isStopButton, startCard } from '../status.mjs'
import { uploadHosted } from '../hosted.mjs'

const id = 'discord-11111111-1111-4111-a111-111111111111'
const userId = '111111111111111111'
const channelId = '222222222222222222'
const messageId = '333333333333333333'
const link = 'https://studio.example.com/#/sessions/' + id

function setup({ dm = true, ephemeral = true, delay, failEdit = false } = {}) {
  const sent = []
  const changes = []
  const attempts = []
  let ms = 0
  const interaction = {
    deferred: true,
    user: {
      id: userId,
      send: async (body) => {
        attempts.push('dm')
        if (!dm) throw Error()
        sent.push(body)
        if (delay) await delay
        return {
          id: messageId,
          channelId,
          edit: async (edit) => {
            if (failEdit) throw Error()
            changes.push(edit)
          },
        }
      },
    },
    createdTimestamp: 0,
    followUp: async (body) => {
      attempts.push('followUp')
      if (!ephemeral) throw Error()
      sent.push(body)
      return { id: messageId }
    },
    webhook: {
      editMessage: async (target, body) => changes.push({ target, ...body }),
    },
  }
  const card = startCard(
    interaction,
    { id, elapsed: () => ms },
    'A `title` @everyone',
    'https://studio.example.com',
    () => ms,
  )
  return {
    sent,
    changes,
    attempts,
    card,
    advance: (value) => {
      ms = value
    },
  }
}

test('the shared clock shows full hours, minutes and seconds without rounding up', () => {
  assert.equal(elapsedTime(-1), '00:00:00')
  assert.equal(elapsedTime(59_999), '00:00:59')
  assert.equal(elapsedTime(60_000), '00:01:00')
  assert.equal(elapsedTime(3_661_000), '01:01:01')
  assert.equal(elapsedTime(6 * 3_600_000), '06:00:00')
  assert.ok(isStopButton({ isButton: () => true, customId: 'studio:stop:' + id }))
  assert.ok(!isStopButton({ isButton: () => false }))
})

test('nothing private is sent or edited while recording, even when DMs are blocked', async () => {
  for (const dm of [true, false]) {
    const { attempts, changes, advance } = setup({ dm })
    advance(3_661_000)
    await setImmediate()
    assert.deepEqual(attempts, [])
    assert.deepEqual(changes, [])
  }
})

test('a slow saving DM becomes one private Studiowick link before the checksummed handoff', async () => {
  const gate = Promise.withResolvers()
  const { card, sent, changes, advance, attempts } = setup({ delay: gate.promise })
  advance(3_661_000)
  void card.update('saving')
  const requests = []
  const handoff = card.processing(3_662_000, (path, data) =>
    uploadHosted(path, data, async (url, options) => {
      requests.push({ url, options, count: changes.length })
      return new Response(null, { status: 204 })
    }),
  )
  await setImmediate()
  assert.deepEqual(attempts, ['dm'])
  assert.equal(sent[0].content, '`A ′title′ @everyone` · 01:01:01')
  assert.deepEqual(sent[0].allowedMentions, { parse: [] })
  assert.equal(sent[0].embeds[0].title, 'Saving recording')
  assert.deepEqual(sent[0].components, [])
  assert.equal(requests.length, 0)
  gate.resolve()
  await handoff
  assert.deepEqual(attempts, ['dm'])
  assert.equal(changes.length, 1)
  assert.equal(changes[0].embeds[0].title, 'Processing in Studiowick')
  assert.match(changes[0].content, /01:01:02$/)
  const button = changes[0].components[0].components[0]
  assert.equal(button.style, ButtonStyle.Link)
  assert.equal(button.url, link)
  assert.equal(button.custom_id, undefined)
  assert.equal(requests.length, 1)
  const [{ url, options, count }] = requests
  assert.equal(count, changes.length)
  assert.equal(url, 'http://studio-ingest.invalid/design-sessions/' + id + '/notification.json')
  assert.equal(options.method, 'PUT')
  assert.deepEqual(JSON.parse(options.body.toString()), { channelId, messageId, userId })
  assert.equal(options.headers['x-content-sha256'], createHash('sha256').update(options.body).digest('hex'))
})

test('blocked DMs fall back to one private result, never the confirmation or queue handoff', async () => {
  const { card, sent, changes, attempts } = setup({ dm: false })
  await card.update('saving')
  assert.equal(sent.length, 0)
  await card.processing(60_000, assert.fail)
  assert.deepEqual(attempts, ['dm', 'followUp'])
  assert.equal(sent[0].flags, MessageFlags.Ephemeral)
  assert.match(sent[0].embeds[0].title, /Follow progress in Studiowick/)
  assert.equal(sent[0].components[0].components[0].url, link)
  await card.update('failed')
  assert.equal(changes[0].target, messageId)
  assert.deepEqual(changes[0].components, [])
  assert.equal(sent.length, 1)
})

test('expired or inaccessible follow-ups cannot publish private session data', async () => {
  for (const expired of [false, true]) {
    const { card, sent, changes, attempts, advance } = setup({ dm: false, ephemeral: false })
    advance(expired ? 90 * 60_000 : 1_000)
    await card.update('saving')
    await card.processing(1000, assert.fail)
    assert.deepEqual(attempts, expired ? ['dm'] : ['dm', 'followUp'])
    assert.deepEqual(sent, [])
    assert.deepEqual(changes, [])
  }
})

test('failed DM edits leave the same message available for Studiowick updates', async () => {
  const { card, attempts } = setup({ failEdit: true })
  await card.update('saving')
  const uploads = []
  await card.processing(1000, (_, bytes) => uploads.push(JSON.parse(bytes.toString())))
  assert.deepEqual(attempts, ['dm'])
  assert.deepEqual(uploads, [{ channelId, messageId, userId }])
})

test('local saves and failures keep the stopped duration without exposing a link', async () => {
  for (const [phase, label] of [
    ['local', 'Saved locally'],
    ['failed', 'Recording incomplete'],
  ]) {
    const { card, changes, attempts, advance } = setup()
    await card.update('saving', 120_000)
    advance(180_000)
    await card.update(phase)
    assert.deepEqual(attempts, ['dm'])
    assert.equal(changes[0].embeds[0].title, label)
    assert.match(changes[0].content, /00:02:00$/)
    assert.deepEqual(changes[0].components, [])
  }
})
