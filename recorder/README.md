# Record a Discord call

Start with a short solo call in a private voice channel. The bot asks everyone in voice for permission and waits for each person to click **I agree** before joining. By default it saves the audio on the machine running the bot.

## Set up a private channel

1. Create a dedicated bot in the [Discord Developer Portal](https://discord.com/developers/applications). Under Installation, choose Guild Install and add the `bot` and `applications.commands` scopes. Use the install link to add it to one server. See [Discord's bot guide](https://docs.discord.com/developers/quick-start/getting-started) for the screens.
2. Give the bot View Channel, Connect and Send Messages in a private, regular voice channel. Give participants access to the channel's text chat and permission to Use Application Commands. Leave Administrator and privileged intents off.
3. Leave the Interactions Endpoint URL empty for local recording. In Discord, enable Developer Mode under Settings > Advanced. Right-click the server, voice channel and your own profile to copy each ID. Find the application ID under General Information in the portal.

## Start the bot on your computer

Install [Bun 1.5.0](https://bun.com/docs/installation) and [FFmpeg](https://ffmpeg.org/download.html). Run these commands from the project root.

```bash
cd recorder
bun ci --ignore-scripts
bun run setup
```

Enter the four IDs and a name for your track. Setup saves them in `recorder/.env` and preserves any existing file. To configure it by hand, copy [.env.example](.env.example) to `.env`.

Open the Bot tab in the portal. Put the token in `DISCORD_BOT_TOKEN` in your editor or export it through a secret manager. Git ignores `recorder/.env`. Keep it private. If FFmpeg isn't on your PATH, set `FFMPEG` to the executable's absolute path.

Run the offline check first. The next command registers `/start` and `/stop` in the configured server. Run it once per bot and server.

```bash
bun run doctor
bun run register
bun start
```

When you see `Studiowick recorder ready`, leave this terminal open. Run one instance per bot.

## Check your first recording

1. Join voice and enter `/start` in that channel's text chat. Choose **Decline** to test cancellation.
2. Use `/start` again. Choose **I agree**, wait for the red recording notice and speak for a few seconds. Press **Stop recording** or use `/stop`. Wait for the saved message.
3. In a second terminal at the project root, run `bun start` or restart an existing preview. Open **Recordings** and play the call. See [Review a Discord recording](../guides/recordings.md) for transcripts, summaries and deletion.

For group calls, agree in advance on who can listen, when to delete files and which services will receive audio or transcripts. Up to 12 people can join a session. A decline, a change in the group before capture or a two-minute timeout cancels the request. During recording anyone on the call can stop it. Returning participants resume their own tracks. A new participant stops the recording. Run `/start` again with the new group.

To let others request recordings, add their Discord user IDs and unique track labels to `RECORDER_SPEAKERS` and restart the bot. Guests can agree, decline and stop a recording. Manage workspace membership separately.

```dotenv
RECORDER_SPEAKERS='{"111111111111111111":"Sam","222222222222222222":"Lee"}'
```

## Troubleshoot

| Symptom | Check |
| --- | --- |
| Commands missing | Confirm the server ID and bot installation. Register commands in the server and check the channel permissions. |
| Bot ignores a command | Use the voice channel's own text chat. Check your user ID in `RECORDER_SPEAKERS` and clear the Interactions Endpoint URL for local use. |
| Voice connection fails or audio is silent | Check your microphone and the host's outbound HTTPS, WebSocket and two-way UDP connectivity. Try a short local call before enabling uploads. |
| Recording missing from the app | Check the terminal for FFmpeg errors and restart the app after the bot finishes saving. If you set `RECORDER_DIR`, use the same absolute path for the app and bot. |

The bot ends a call after six hours, when everyone leaves or when it loses access to the participant list. A failed voice reconnect ends capture after 20 seconds. Wait for encoding and any transfers to finish before shutting down.

## Recover an interrupted recording

The default folder is `.local/design-sessions/prepared/<id>/` at the project root. It contains a playback mix (`audio.m4a`), individual FLAC tracks, two-minute clips, a manifest with speaker IDs and names, and raw packet journals. Use encrypted storage with restricted access. Local files remain until you remove them. The bot also sends the requester a private Discord message with the title, duration and save status.

If a crash leaves an incomplete recording, stop the bot and run this command from `recorder/` with the actual call directory.

```bash
bun recover.mjs /path/to/discord-session-directory
```

Recovery reads complete journal packets into a new local recording. It preserves the original start time and estimates the end. Check playback before sharing. If the manifest exists and only an upload failed, use the [manual upload steps](../guides/recordings.md#share-recordings-with-a-team).

## Upload to a hosted workspace

Configure [private recording storage](../guides/recordings.md#share-recordings-with-a-team) first. Cloud mode sends clips to R2 during a call and publishes the manifest when the upload finishes. The hosted worker sends speech to Workers AI for transcription. Optional summaries send transcript text and speaker labels to OpenAI.

For a persistent host, install the root dependencies too. Set `RECORDER_UPLOAD=1` and `STUDIO_ORIGIN` to your workspace URL, such as `https://team.example.com`, with no trailing slash. Supply `R2_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` at runtime. Restrict the credentials to object reads and writes in that bucket. Run `bun run doctor` and restart the bot. Local copies stay on disk.

### Run on Docker

Build from the project root. Use a restricted environment file outside the repository. Docker's `--env-file` keeps literal quotes, so remove the outer single quotes from `RECORDER_SPEAKERS` and leave the JSON double quotes intact. The named volume stores recordings at `/data` inside the container.

```bash
docker build -f recorder/Dockerfile -t studiowick-recorder .
docker run --rm --env-file /secure/recorder.env studiowick-recorder bun register.mjs
docker run --name studiowick-recorder --init --stop-timeout 600 \
  --env-file /secure/recorder.env -v studiowick-recordings:/data studiowick-recorder
```

### Run on demand with Cloudflare Containers

Use this option if you want the bot to wake when someone requests a call. You'll need [Cloudflare Containers](https://developers.cloudflare.com/containers/get-started/), Docker, a [hosted workspace](../guides/hosting.md) and a private R2 bucket. Check [pricing](https://developers.cloudflare.com/containers/platform/pricing/) before deployment. The container reserves one vCPU, 1 GiB of memory and 12 GB of temporary disk. It exits after a call or ten idle minutes.

1. Stop any other instance and register the commands once. In `recorder/`, set `STUDIO_ORIGIN`, `STUDIO_SESSION_BUCKET`, `DISCORD_APPLICATION_ID` and `DISCORD_PUBLIC_KEY` for the build. Use the verification key from General Information. The service name defaults to `studiowick-recorder`. To change it, set `STUDIO_RECORDER_SERVICE` for both builds.
2. Run `bun run cf:build` and `bun run cf:deploy --prebuilt --dry-run`. Check the workspace origin and bucket. Use a private JSON file outside the checkout with four string values named `DISCORD_BOT_TOKEN`, `DISCORD_GUILD_ID`, `DISCORD_VOICE_CHANNEL_ID` and `RECORDER_SPEAKERS`. Encode the speaker mapping as a JSON string.
3. Deploy from `recorder/` with `bun run cf:deploy --prebuilt --secrets-file /secure/recorder.json`. Keep the recorder Worker private. In the main workspace's deployment environment, set `STUDIO_RECORDER_SERVICE` to the service name. Redeploy from the project root with `bun run cf:deploy`.
4. Set the Discord [Interactions Endpoint URL](https://docs.discord.com/developers/interactions/overview) to your workspace origin plus `/api/discord/interactions`. Discord must accept the signed verification ping. Clear the endpoint before switching back to a local process.
5. Try `/start`. Review the private participant list, choose **Request consent**, then follow the shared prompt. Test playback, transcription and the private status message before relying on this setup.

The container uses a private Worker binding for uploads. If it stops unexpectedly, only transferred objects survive. Choose persistent storage if you need journal recovery. Hosted progress messages use the initiator's Discord user, DM channel and message IDs in `notification.json` under the recording prefix.

## Test a change

From `recorder/`, run `bun run verify` with FFmpeg available. The offline suite checks consent, signed interactions, audio timing, recovery and uploads with synthetic packets. The [voice receiver](https://discord.js.org/docs/packages/voice/0.19.2/VoiceReceiver:Class) exposes per-user Opus streams. [receive.mjs](receive.mjs) also uses an internal packet hook for timing. After changing voice dependencies, test a real call with overlapping speech, a reconnect and playback across the two-minute boundary.
