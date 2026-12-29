import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { consentRequest, permittedRoster } from '../consent.mjs'

const ids = ['one', 'two']
const group = ids.map((discordId) => ({ discordId }))

async function pending(timeout) {
  const request = consentRequest(ids, 'Audio stays local.', timeout)
  const sent = []
  const result = request.ask({
    async send(message) {
      sent.push(message)
      return { id: 'card', edit: async (body) => sent.push(body) }
    },
  })
  await setImmediate()
  const buttons = sent[0].components[0].components
  const vote = (user, index = 0, patch) =>
    request.answer({
      user: { id: user },
      message: { id: 'card' },
      customId: buttons[index].custom_id,
      ...patch,
    })
  return { request, sent, vote, result }
}

test('every voice participant must consent on the current message', async () => {
  const { sent, vote, result } = await pending()
  assert.match(sent[0].content, /Audio stays local/)
  assert.ok(!vote('three'))
  assert.ok(!vote('two', 0, { message: { id: 'wrong' } }))
  assert.ok(!vote('two', 0, { customId: 'studio:agree:old' }))
  assert.ok(vote('one'))
  assert.ok(vote('one'))
  await setImmediate()
  assert.equal(sent.length, 1)
  assert.ok(vote('two'))
  assert.equal(await result, true)
  assert.deepEqual(sent[1].components, [])
  assert.ok(!vote('two'))
})

test('decline, cancellation and timeout all prevent capture, including a late answer', async () => {
  const { result, vote } = await pending()
  vote('one')
  vote('one', 1)
  assert.ok(!vote('two'))
  assert.equal(await result, false)
  const cancelled = await pending()
  cancelled.request.cancel()
  assert.equal(await cancelled.result, false)
  assert.equal(await (await pending(5)).result, false)
})

test('roster changes invalidate consent during startup and a newcomer stops capture', () => {
  assert.ok(permittedRoster([...group].reverse(), ids, false))
  assert.ok(!permittedRoster(group.slice(1), ids, false))
  assert.ok(permittedRoster(group.slice(1), ids, true))
  assert.ok(permittedRoster(group, ids, true))
  assert.ok(!permittedRoster([...group, { discordId: 'three' }], ids, true))
})
