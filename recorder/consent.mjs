import { randomUUID } from 'node:crypto'
import { ButtonStyle, ComponentType } from 'discord.js'
import { sameParticipants } from './config.mjs'

// Hold answers in memory for this message. An old click or a second vote from
// the same account can never stand in for another participant.
export function consentRequest(ids, destination, timeout = 120_000) {
  const outstanding = new Set(ids)
  if (!ids.length || outstanding.size !== ids.length) throw Error('Invalid participant list')
  const nonce = randomUUID()
  const agree = 'studio:agree:' + nonce
  const decline = 'studio:decline:' + nonce
  const { promise, resolve } = Promise.withResolvers()
  let message
  let complete = false
  let deadline
  function finish(result) {
    complete = true
    resolve(result)
  }
  return {
    async ask(channel) {
      message = await channel.send({
        content:
          'Record this conversation? ' +
          destination +
          ' Everyone in voice must agree within two minutes. Anyone can decline or use /stop.',
        components: [
          {
            type: ComponentType.ActionRow,
            components: [
              { type: ComponentType.Button, style: ButtonStyle.Success, label: 'I agree', custom_id: agree },
              { type: ComponentType.Button, style: ButtonStyle.Secondary, label: 'Decline', custom_id: decline },
            ],
          },
        ],
        allowedMentions: { parse: [] },
      })
      if (!message.id) throw Error('Could not identify consent request')
      deadline = Date.now() + timeout
      const timer = setTimeout(() => finish(false), timeout)
      const approved = await promise
      clearTimeout(timer)
      await message.edit({
        content: approved ? 'Everyone agreed. Wait for the red recording notice.' : 'Recording request cancelled.',
        components: [],
      })
      return approved
    },
    answer(click) {
      if (
        complete ||
        !deadline ||
        Date.now() >= deadline ||
        click.message?.id !== message.id ||
        !ids.includes(click.user.id) ||
        ![agree, decline].includes(click.customId)
      )
        return false
      if (click.customId === decline) finish(false)
      else {
        outstanding.delete(click.user.id)
        if (!outstanding.size) finish(true)
      }
      return true
    },
    cancel: () => finish(false),
  }
}

// Before capture, any change cancels the request. During capture, people who
// agreed can leave and rejoin, but a new arrival stops the session.
export function permittedRoster(present, ids, recording) {
  return recording ? present.every((s) => ids.includes(s.discordId)) : sameParticipants(present, ids)
}
