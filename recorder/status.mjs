import { ButtonStyle, ComponentType, MessageFlags } from 'discord.js'

const phases = {
  saving: ['Saving recording', 0xe7a34b],
  processing: ['Processing in Studiowick', 0xe7a34b],
  local: ['Saved locally', 0x3eb489],
  failed: ['Recording incomplete', 0xd84949],
  saved: ['Recording stopped · Follow progress in Studiowick', 0xe7a34b],
}

export function elapsedTime(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((n) => String(n).padStart(2, '0'))
    .join(':')
}

function payload(id, title, phase, ms, origin) {
  const [label, color] = phases[phase]
  const link = {
    type: ComponentType.Button,
    style: ButtonStyle.Link,
    label: 'Open in Studiowick',
    url: origin + '/#/sessions/' + id,
  }
  return {
    // Keep title and duration outside the embed so the queue can replace the phase alone.
    content: '`' + title.replaceAll('`', '′') + '` · ' + elapsedTime(ms),
    embeds: [{ title: label, color }],
    components:
      origin && (phase === 'processing' || phase === 'saved')
        ? [{ type: ComponentType.ActionRow, components: [link] }]
        : [],
    allowedMentions: { parse: [] },
  }
}

export function isStopButton(event) {
  return event.isButton() && event.customId.startsWith('studio:stop:')
}

// The shared voice notice is the only recording widget. Open a private DM
// on stop and finish its edits before handing the message to Studiowick.
export function startCard(interaction, session, title, origin, now = Date.now) {
  const { id } = session
  const expires = interaction.createdTimestamp + 14 * 60_000
  let dm
  let followUpId
  let stoppedAt
  let tail = Promise.resolve()

  function update(state, ms = stoppedAt ?? session.elapsed()) {
    const first = stoppedAt === undefined
    stoppedAt = ms
    tail = tail
      .then(async () => {
        const body = payload(id, title, state, ms, origin)
        if (first) {
          dm = await interaction.user.send(body).catch(() => undefined)
          if (dm) return
        }
        if (dm) return dm.edit(body)

        // A blocked DM can only fall back to a short-lived private result.
        // Never leave a saving indicator that could expire before the link arrives.
        if (state === 'saving' || now() >= expires) return
        if (followUpId) return interaction.webhook.editMessage(followUpId, body)
        const result = state === 'processing' ? payload(id, title, 'saved', ms, origin) : body
        const message = await interaction.followUp({ ...result, flags: MessageFlags.Ephemeral })
        followUpId = message.id
      })
      .catch(() => {})
    return tail
  }

  return {
    update,
    async processing(ms, upload) {
      await update('processing', ms)
      if (!dm || !upload) return
      const metadata = Buffer.from(
        JSON.stringify({ channelId: dm.channelId, messageId: dm.id, userId: interaction.user.id }),
      )
      await upload('design-sessions/' + id + '/notification.json', metadata)
    },
  }
}
