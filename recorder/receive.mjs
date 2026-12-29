import { EndBehaviorType } from '@discordjs/voice'

// VoiceReceiver.subscribe() emits the Opus buffer without the RTP header.
// Isolate this version-pinned hook. The library still validates/decrypts each
// packet (including DAVE) and maps the SSRC to the subscribed Discord ID.
export function listen(receiver, session, onError) {
  if (typeof receiver.parsePacket !== 'function') throw new Error('Incompatible voice receiver')
  const parse = receiver.parsePacket.bind(receiver)
  const metadata = new WeakMap()
  receiver.parsePacket = (msg, ...args) => {
    const opus = parse(msg, ...args)
    if (opus)
      metadata.set(opus, {
        sequence: msg.readUInt16BE(2),
        timestamp: msg.readUInt32BE(4),
        ssrc: msg.readUInt32BE(8),
      })
    return opus
  }
  let closed = false
  let present = new Set(session.tracks.map((t) => t.speaker.discordId))
  function subscribe({ speaker, timeline }, i) {
    const stream = receiver.subscribe(speaker.discordId, { end: { behavior: EndBehaviorType.Manual } })
    stream.on('data', (opus) => {
      if (closed || !present.has(speaker.discordId)) return
      try {
        session.packet(i, opus, metadata.get(opus))
      } catch {
        onError(true)
      }
    })
    stream.on('error', () => onError(false))
    stream.once('close', () => {
      if (closed) return
      timeline.resetClock()
      subscribe(session.tracks[i], i)
    })
  }
  session.tracks.forEach(subscribe)
  return {
    participants(speakers) {
      if (closed) return
      // Keep one subscription per track until stop. A returning speaker
      // can use a new RTP clock but must stay on the same session timeline.
      const current = new Set(speakers.map((s) => s.discordId))
      for (const { speaker, timeline } of session.tracks) {
        if (present.has(speaker.discordId) && !current.has(speaker.discordId)) timeline.resetClock()
      }
      present = current
      for (const speaker of speakers) {
        if (session.tracks.some((t) => t.speaker.discordId === speaker.discordId)) continue
        const i = session.addSpeaker(speaker)
        subscribe(session.tracks[i], i)
      }
    },
    close() {
      closed = true
      for (const { speaker } of session.tracks) receiver.subscriptions.get(speaker.discordId)?.destroy()
      receiver.parsePacket = parse
    },
  }
}
