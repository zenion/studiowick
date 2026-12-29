import { ChannelType, Client, Events, GatewayIntentBits, MessageFlags, PermissionFlagsBits } from 'discord.js'
import { entersState, joinVoiceChannel, VoiceConnectionStatus as Voice } from '@discordjs/voice'
import { controls, checkFFmpeg, recorderSettings, root, sameParticipants, sessionTitle } from './config.mjs'
import { consentRequest, permittedRoster } from './consent.mjs'
import { LIMIT_MS, openSession } from './session.mjs'
import { listen } from './receive.mjs'
import { hostState, serveHost, uploadHosted } from './hosted.mjs'
import { hostedInteractions, recordingNotice } from './interactions.mjs'
import { elapsedTime, isStopButton, startCard } from './status.mjs'

const settings = recorderSettings()
checkFFmpeg()
const { applicationId, token, guildId, channelId, speakers, cloudId, origin } = settings
const policy = controls(guildId, channelId, speakers)
const upload = !settings.upload
  ? undefined
  : cloudId
    ? uploadHosted
    : (await import('../scripts/session-upload.ts')).putFile
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  allowedMentions: { parse: [] },
})
let active
let shuttingDown = false
let loginFailed = false

function permitted(channel) {
  return (
    channel?.type === ChannelType.GuildVoice &&
    channel
      .permissionsFor(client.user)
      ?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.SendMessages])
  )
}

const closeHost =
  cloudId &&
  serveHost(
    () =>
      hostState({
        active,
        shuttingDown,
        failed: loginFailed,
        connected: client.isReady(),
        permitted: client.isReady() && permitted(client.guilds.cache.get(guildId)?.channels.cache.get(channelId)),
      }),
    shutdown,
    hostedInteractions(client, policy, command),
    () => {
      if (!client.isReady()) return
      const guild = client.guilds.cache.get(guildId)
      return guild?.available ? (attendance(guild)?.map((s) => s.discordId) ?? null) : null
    },
  )

function attendance(guild, recorded) {
  return policy.attendance(guild.voiceStates.cache.values(), client.user.id, recorded)
}

// A session keeps all its tracks, even when the channel temporarily has
// fewer people in it. Refresh after each startup await as well as on joins.
function refreshParticipants(call) {
  if (call.stopping) return false
  const recorded = call.session?.tracks.map((t) => t.speaker)
  const present = call.guild.available && attendance(call.guild, recorded)
  let reason
  if (!call.guild.available) reason = 'Lost access to the voice channel.'
  else if (!present) reason = 'Cannot verify the group. Each session supports up to 12 different people.'
  else if (!present.length) reason = 'Everyone left the voice channel.'
  else if (!permittedRoster(present, call.ids, !!call.listener))
    reason = 'The group changed. Use /start again to ask everyone for permission.'
  if (reason) {
    void stop(call, reason)
    return false
  }
  try {
    call.present = present
    call.listener?.participants(present)
    call.notice?.participants(present)
    return true
  } catch {
    void stop(call, 'Could not add a speaker.')
    return false
  }
}

function participated(call, id) {
  return call.session
    ? call.session.tracks.some((t) => t.speaker.discordId === id)
    : call.present.some((s) => s.discordId === id)
}

function notify(call, content) {
  return call.channel.send(content).catch(() => console.warn('Could not deliver recording status.'))
}

function stoppedNotice(call, content) {
  return call.notice ? call.notice.stopped(content).catch(() => notify(call, content)) : notify(call, content)
}

function stop(call, reason) {
  if (call.done) return call.done
  call.stopping = true
  call.consent?.cancel()
  void call.card?.update('saving')
  const duration = call.session ? ' · ' + elapsedTime(call.session.elapsed()) : ''
  const stopped = '⏹️ Recording stopped' + duration + '. ' + reason + ' '
  const saving = call.session ? stoppedNotice(call, stopped + 'Saving all tracks.') : undefined
  clearInterval(call.interval)
  clearTimeout(call.timeout)
  call.listener?.close()
  if (call.voice && call.voice.state.status !== Voice.Destroyed) call.voice.destroy()
  call.done = (async () => {
    // Finalize an open session immediately, even if its public notice is still being edited.
    if (!call.session) await call.starting
    if (!call.session) {
      await stoppedNotice(call, 'Recording did not start. ' + reason)
      return
    }
    const result = await call.session.stop((ms) => call.card?.processing(ms, cloudId ? uploadHosted : undefined))
    if (result.uploadFailed || result.missing) await call.card?.update('failed', result.manifest.durationMs)
    else if (!upload) await call.card?.update('local', result.manifest.durationMs)
    let status = cloudId
      ? 'Uploaded to Studiowick storage.'
      : upload
        ? 'Saved locally and uploaded to Studiowick storage.'
        : 'Saved locally.'
    if (result.uploadFailed || result.missing)
      status = cloudId
        ? 'Studiowick import incomplete. Check uploaded audio before continuing. The temporary recorder is shutting down.'
        : 'Saved locally. Check missing audio or upload errors before importing manually.'
    if (cloudId && result.missing)
      status = 'No voice packets received. No session was uploaded. Check your microphone and try /start again.'
    if (!result.missing && result.silent) status += ' Some participants sent no audio.'
    if (result.dropped) status += ' Some audio packets were discarded.'
    await saving
    await stoppedNotice(call, stopped + status)
  })()
    .catch(async () => {
      await call.card?.update('failed')
      console.error('Session could not be finalized.')
      await saving
      return stoppedNotice(
        call,
        cloudId
          ? 'Recording interrupted. Only uploaded files will survive shutdown.'
          : 'Recording interrupted. Check the local journals before retrying.',
      )
    })
    .finally(() => {
      active = undefined
      if (cloudId) void shutdown()
    })
  return call.done
}

async function start(call, interaction) {
  const destination = upload
    ? 'This session goes to private cloud storage for AI transcription and possible summarization.'
    : 'Audio stays on the recorder until manually shared.'
  if (!interaction.deferred) {
    await interaction.reply({
      content: 'Use the buttons in voice chat to agree or decline.',
      flags: MessageFlags.Ephemeral,
    })
  }
  if (!refreshParticipants(call)) return
  call.consent = consentRequest(call.ids, destination)
  const agreed = await call.consent.ask(interaction.channel)
  if (call.stopping) return
  if (!agreed) {
    void stop(call, 'Request cancelled or expired.')
    return
  }
  if (!refreshParticipants(call)) return
  call.notice = await recordingNotice(interaction, call.present, destination)
  if (!refreshParticipants(call)) return
  const voice = (call.voice = joinVoiceChannel({
    guildId,
    channelId,
    adapterCreator: call.guild.voiceAdapterCreator,
    selfMute: true,
    selfDeaf: false,
    daveEncryption: true,
  }))
  const fail = () => stop(call, 'Voice or local capture failed.')
  let errors = 0
  function receiverError(fatal) {
    if (call.stopping) return
    if (fatal || ++errors >= 5) void fail()
    else if (errors === 1) void notify(call, 'Voice receive error. Check for gaps in the saved audio.')
  }
  voice.on('error', () => receiverError(false))
  await entersState(voice, Voice.Ready, 20_000)
  if (!refreshParticipants(call)) return
  const title = sessionTitle(interaction.options.getString('title'))
  call.session = await openSession({
    root,
    speakers: call.present,
    cloudId,
    upload,
    onFailure: fail,
    onUploadFailure: () => {
      if (!call.stopping) call.notice.update('warning')
      void notify(
        call,
        cloudId
          ? 'Upload failed. Some audio may be lost. Stop and check Studiowick storage.'
          : 'Cloud upload failed. Keeping this session on the recorder for manual import.',
      )
    },
    title,
  })
  if (call.stopping) return
  const session = call.session
  if (!refreshParticipants(call)) return
  call.listener = listen(voice.receiver, session, receiverError)
  if (!refreshParticipants(call)) return
  call.card = startCard(interaction, session, title, origin)
  voice.on('stateChange', (previous, current) => {
    if (call.stopping || previous.status !== Voice.Ready || current.status === Voice.Ready) return
    for (const track of session.tracks) track.timeline.resetClock()
    call.notice.update('reconnecting')
    void entersState(voice, Voice.Ready, 20_000)
      .then(() => {
        if (!call.stopping) call.notice.update('recording')
      })
      .catch(fail)
  })
  let checked = false
  call.interval = setInterval(() => {
    try {
      session.tick()
      call.notice.tick()
      if (!checked && session.elapsed() >= 60_000) {
        checked = true
        if (!session.tracks.some((t) => t.count))
          void notify(call, 'No audio yet. Please check microphones and voice permissions.')
      }
    } catch {
      void fail()
    }
  }, 250)
  call.timeout = setTimeout(() => stop(call, 'Six-hour limit reached.'), LIMIT_MS)
  await call.notice.recording(session)
  call.announced = true
}

async function command(interaction) {
  const deny = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral })
  if (interaction.isButton() && !isStopButton(interaction)) {
    const call = active
    if (!call || call.stopping || !policy.inChannel(interaction) || !call.consent?.answer(interaction))
      return deny('This recording request is inactive or for another group.')
    const accepted = interaction.customId.startsWith('studio:agree:')
    return interaction.reply({
      content: accepted ? 'You agreed. Wait for the red recording notice.' : 'You declined. Recording cancelled.',
      flags: MessageFlags.Ephemeral,
    })
  }
  if (isStopButton(interaction)) {
    const call = active
    if (!call || call.stopping) return deny('This recording control is inactive.')
    const channelStop =
      call.notice?.accepts(interaction) &&
      policy.inChannel(interaction) &&
      participated(call, interaction.user.id) &&
      interaction.channel?.type === ChannelType.GuildVoice
    if (!channelStop) return deny('This recording control is inactive.')
    // Start acknowledging immediately. Never delay stopping capture on Discord REST.
    const acknowledged = interaction.deferUpdate()
    void stop(call, 'Stopped by a participant.')
    return acknowledged
  }
  if (!interaction.isChatInputCommand() || !['start', 'stop'].includes(interaction.commandName)) return
  if (!policy.inChannel(interaction) || interaction.channel?.type !== ChannelType.GuildVoice) {
    return deny('Use the configured private voice chat.')
  }
  if (interaction.commandName === 'stop') {
    if (!active || active.stopping) return deny('No active recording.')
    if (!participated(active, interaction.user.id)) return deny('Only participants in this recording can stop it.')
    void stop(active, 'Stopped by a participant.')
    return interaction.reply({ content: 'Stop requested.', flags: MessageFlags.Ephemeral })
  }
  if (!policy.authorized(interaction.user.id)) return deny('Only enrolled members can start recordings.')
  if (active || shuttingDown) return deny('Already recording or finishing a session.')
  // Hosted Gateway commands cannot bypass confirmation if the HTTP endpoint is unset.
  if (cloudId && !interaction.expectedIds)
    return deny('Recording requires a confirmation card. Check the Discord app configuration.')
  if (!interaction.guild?.available) return deny('Cannot verify who is in voice. Please try again.')
  const present = attendance(interaction.guild)
  if (!present) return deny('Cannot verify who is in voice. Check that there are at most 12 people.')
  if (cloudId && !sameParticipants(present, interaction.expectedIds)) {
    return deny('The people in voice changed. Use /start again and confirm everyone agrees.')
  }
  if (!present.some((s) => s.discordId === interaction.user.id)) {
    return deny('Join the private voice channel, then use /start again.')
  }
  if (!permitted(interaction.channel)) {
    return deny('The recorder needs View Channel, Connect and Send Messages in the voice channel.')
  }
  const call = (active = {
    guild: interaction.guild,
    channel: interaction.channel,
    present,
    ids: present.map((s) => s.discordId),
  })
  call.starting = start(call, interaction)
    .catch(() => {
      void stop(call, 'Check voice permissions, FFmpeg and disk space.')
    })
    .then(async () => {
      if (call.announced || (!interaction.deferred && !interaction.replied)) return
      await interaction
        .editReply({ content: 'Recording cancelled. Check the voice chat before retrying.', components: [] })
        .catch(() => {})
    })
}

client.on(
  Events.InteractionCreate,
  (event) => void command(event).catch(() => console.warn('Command unavailable.')),
)
client.on(Events.VoiceStateUpdate, (before, after) => {
  if (!active || active.stopping || after.guild.id !== guildId) return
  if (before.channelId === after.channelId || (before.channelId !== channelId && after.channelId !== channelId))
    return
  if (after.id === client.user.id && before.channelId === channelId && after.channelId !== channelId) {
    void stop(active, 'The bot left the private channel.')
  } else refreshParticipants(active)
})
client.on(Events.Error, () => console.warn('Discord gateway error.'))
for (const event of [Events.GuildUnavailable, Events.GuildDelete]) {
  client.on(event, (guild) => {
    if (active && guild.id === guildId) void stop(active, 'Lost access to the server.')
  })
}
client.on(Events.ShardDisconnect, () => {
  if (active) void stop(active, 'Lost gateway access to the participant list.')
})
client.once(Events.ClientReady, () => {
  if (client.application?.id !== applicationId) {
    console.error('The bot token belongs to a different application. Check DISCORD_APPLICATION_ID.')
    process.exitCode = 1
    void shutdown()
    return
  }
  const channel = client.guilds.cache.get(guildId)?.channels.cache.get(channelId)
  if (!permitted(channel))
    console.warn('Check the server and voice channel IDs. Grant View Channel, Connect and Send Messages.')
  else console.log('Studiowick recorder ready. Uploads ' + (upload ? 'enabled.' : 'disabled.'))
})
async function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  if (closeHost) closeHost()
  if (active) await stop(active, 'Recorder shutting down.')
  await client.destroy()
}
for (const event of ['SIGINT', 'SIGTERM']) process.once(event, shutdown)
try {
  await client.login(token)
} catch {
  loginFailed = true
  console.error('Could not sign in to Discord. Check recorder credentials and connectivity.')
  await client.destroy()
  process.exitCode = 1
}
