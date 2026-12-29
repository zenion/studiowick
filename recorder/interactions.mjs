import { ButtonStyle, ComponentType, InteractionWebhook, MessageFlags } from 'discord.js'
import { z } from 'zod'
import { elapsedTime } from './status.mjs'

const snowflake = z.string().regex(/^[1-9]\d{16,19}$/)
const base = {
  id: snowflake,
  applicationId: snowflake,
  token: z.string().min(1).max(1024),
  createdTimestamp: z.int().positive(),
  userId: snowflake,
  channelId: snowflake,
}
const relay = z.discriminatedUnion('kind', [
  z.strictObject({
    ...base,
    kind: z.literal('start'),
    guildId: snowflake,
    title: z.string().max(140).optional(),
    expectedIds: z.array(snowflake).min(1).max(12),
  }),
  z.strictObject({ ...base, kind: z.literal('stop'), guildId: snowflake }),
  z.strictObject({
    ...base,
    kind: z.literal('button'),
    guildId: snowflake,
    messageId: snowflake,
    customId: z.string().regex(/^studio:(?:stop:discord-|agree:|decline:)[a-f0-9-]{36}$/),
  }),
])

// A regular bot message stays editable after the interaction token expires.
// The public notice contains only operational status, never the private card.
export async function recordingNotice(interaction, speakers, destination) {
  if (!interaction.deferred && !interaction.replied) {
    await interaction.reply({
      content:
        'Wait for the red recording notice in voice chat. Use its Stop recording button or /stop to finish.',
      flags: MessageFlags.Ephemeral,
    })
  }
  const { guildId, channelId } = interaction
  const participants = new Set(speakers.map((s) => s.discordId))
  let presentCount = speakers.length
  const group = () => presentCount + (presentCount === 1 ? ' participant' : ' participants')
  const details = 'A new arrival stops the recording. ' + destination
  const message = await interaction.channel.send({
    content: 'Preparing to record ' + group() + ' for Studiowick. ' + details + ' Any participant can use /stop.',
    allowedMentions: { parse: [] },
  })
  if (!message.id) throw Error('Cannot identify the recording notice.')
  let session
  let control
  let next = 0
  let updating = false
  let reconnecting = false
  let uploadError = false
  let ended = false
  let tail = Promise.resolve()
  // A late recording edit must never restore the button after a stop.
  function edit(body) {
    const operation = tail.then(() => message.edit({ ...body, allowedMentions: { parse: [] } }))
    tail = operation.catch(() => {})
    return operation
  }
  function refresh() {
    const ms = session.elapsed()
    next = ms + 15_000
    const label = reconnecting
      ? '🟠 **Reconnecting to voice**'
      : uploadError
        ? '🟠 **Recording with upload errors**'
        : '🔴 **Recording**'
    // Plain message formatting works with Send Messages alone. An embed
    // could hide the timer for channels that do not grant Embed Links.
    return edit({
      content: label + ' · `' + elapsedTime(ms) + '` · ' + group() + '\n-# ' + details,
      components: [
        {
          type: ComponentType.ActionRow,
          components: [
            {
              type: ComponentType.Button,
              style: ButtonStyle.Danger,
              label: 'Stop recording',
              custom_id: control,
            },
          ],
        },
      ],
    })
  }
  return {
    async recording(active) {
      if (ended || session) return
      session = active
      control = 'studio:stop:' + session.id
      await refresh()
      // Only retire the confirmation once the real Stop button is visible.
      // A dismissed or slow private message cannot block capture or Stop.
      void interaction
        .deleteReply()
        .catch(() =>
          interaction.editReply({ content: 'Use the recording controls in voice chat.', components: [] }),
        )
        .catch(() => {})
    },
    participants(present) {
      if (ended) return
      for (const { discordId } of present) participants.add(discordId)
      if (present.length === presentCount) return
      presentCount = present.length
      // Coalesce rapid joins and leaves into the next timer update.
      if (session) next = Math.min(next, session.elapsed() + 1000)
    },
    tick() {
      if (ended || !session || updating || session.elapsed() < next) return
      updating = true
      void refresh()
      void tail.then(() => {
        updating = false
      })
    },
    update(phase) {
      if (ended || !session) return
      if (phase === 'warning') uploadError = true
      else reconnecting = phase === 'reconnecting'
      void refresh()
    },
    accepts(event) {
      return (
        !!control &&
        !ended &&
        event.customId === control &&
        event.guildId === guildId &&
        event.channelId === channelId &&
        event.message?.id === message.id &&
        participants.has(event.user.id)
      )
    },
    stopped(content) {
      ended = true
      return edit({ content, components: [] })
    },
  }
}

// The private port receives only normalized events from the verifying Worker.
// Resolve live channel and voice state here, with the same policy as Gateway commands.
export function hostedInteractions(client, policy, command, now = Date.now) {
  const seen = new Map()
  return (value) => {
    const parsed = relay.safeParse(value)
    if (!parsed.success) return 400
    const {
      id,
      applicationId,
      token,
      kind,
      userId,
      guildId,
      channelId,
      messageId,
      customId,
      createdTimestamp,
      title,
      expectedIds,
    } = parsed.data
    const time = now()
    if (createdTimestamp < time - 100_000 || createdTimestamp > time + 5_000) return 400
    if (!client.isReady()) return 503
    if (client.user.id !== applicationId || client.application?.id !== applicationId) return 400
    const user = { id: userId, send: (body) => client.users.send(userId, body) }
    if (!policy.inChannel({ guildId, channelId }) || (kind === 'start' && !policy.authorized(userId))) return 400
    if (expectedIds && (new Set(expectedIds).size !== expectedIds.length || !expectedIds.includes(userId)))
      return 400
    for (const [key, expires] of seen) if (expires < time) seen.delete(key)
    if (seen.has(id)) return 202
    seen.set(id, createdTimestamp + 100_000)

    const guild = client.guilds.cache.get(guildId)
    const webhook = new InteractionWebhook(client, applicationId, token)
    const button = kind === 'button'
    const interaction = {
      guildId,
      guild,
      channelId,
      channel: guild?.channels.cache.get(channelId),
      user,
      createdTimestamp,
      expectedIds,
      commandName: kind,
      options: { getString: (name) => (name === 'title' ? title : undefined) },
      message: button ? { id: messageId } : undefined,
      customId,
      isButton: () => button,
      isChatInputCommand: () => !button,
      deferred: true,
      deferUpdate: async () => {}, // Type 6 was sent by the Worker.
      webhook,
      deleteReply: () => webhook.deleteMessage('@original'),
      editReply: (body) => webhook.editMessage('@original', body),
      followUp: (body) => webhook.send(body),
      // Denying a button press must never overwrite the shared controls.
      reply: ({ content }) =>
        button
          ? webhook.send({ content, flags: MessageFlags.Ephemeral })
          : webhook.editMessage('@original', { content, components: [], embeds: [] }),
    }
    // Commit before the first await in command, without holding the HTTP connection
    // through Discord voice negotiation. Only interaction IDs survive for deduplication.
    void command(interaction).catch(() => console.warn('Command unavailable.'))
    return 202
  }
}
