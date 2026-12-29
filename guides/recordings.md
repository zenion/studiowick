# Review a Discord recording

Run the [Discord recorder](../recorder/README.md) in a private channel. Agree on who can listen, where the files will live, when to delete them and whether to use transcription or AI summaries. Everyone in the call must opt in. If someone joins during a recording, the bot stops. Run `/start` again to ask the new group for permission.

## Listen on your computer

1. Finish a short recording and wait for the bot to save it.
2. From the project root, run `bun run start`. If the app is running, restart it to pick up new files.
3. Open **Recordings** and choose the call. Play a few seconds near the end to check the mix.

Studiowick reads `.local/design-sessions/prepared/` on startup. If you moved the recordings, set `RECORDER_DIR` to the same absolute path for the bot, app and command line. Keep the folder outside Git. Anyone who can reach the local server can listen, so use a trusted computer or run `bun run start --no-sessions` to hide the archive.

If a call is missing, look for `audio.m4a` and `manifest.json` in its folder. From the project root, list the calls to see IDs, UTC start times and durations. Replace the sample ID with yours before running `check`.

```bash
node scripts/sessions.ts list
id=discord-00000000-0000-4000-8000-000000000000
node scripts/sessions.ts check "$id"
```

Both commands run offline. If the bot stopped before saving a manifest, follow the [recorder recovery steps](../recorder/README.md#recover-an-interrupted-recording).

## Link speakers to GitHub accounts

To show team names alongside Discord handles, add `.local/design-sessions/speakers.json` before the first import. Use one entry per person. The key is the Discord user ID and `id` is the numeric GitHub account ID.

```json
{
  "111111111111111111": { "name": "Taylor", "login": "example", "id": "123456" }
}
```

Studiowick saves these labels at import time. Edit the file for future calls and manage workspace access separately on the Team page.

## Add a transcript or summary

Cloud processing can incur charges. The `transcribe` command sends audio clips to Cloudflare Workers AI. Confirm the active account has permission to run Workers AI. If you need to sign in, run `bun run cf auth login` first.

```bash
bun run cf auth whoami
node scripts/sessions.ts transcribe "$id"
```

Reopen the recording to read the transcript. Click a timestamp to hear the original words. Transcription defaults to English. To change the language, edit `options.language` in [session-core.ts](../src/session-core.ts).

To add a summary, supply `OPENAI_API_KEY` through your secret manager and run `node scripts/sessions.ts summarize "$id"`. This sends transcript text, speaker labels and cue IDs to OpenAI. The request sets `store: false` and uses the model named in `summaryModel`. Check the cited passages before you act on a decision or assign a task.

If transcription stops, rerun it to reuse saved results. To rebuild the transcript offline from a complete set of results, use `node scripts/sessions.ts assemble "$id"`. Once a summary links to the transcript, keep both files together. Reprocessing under a new ID keeps existing notes attached to their original passages.

## Share recordings with a team

Start with [the hosted workspace](hosting.md). All owners can listen, read transcripts and delete recordings. To grant review access to selected contributors or leads, set `STUDIO_SESSION_REVIEWERS` to their comma-separated numeric GitHub IDs at build time. This grants access to the entire archive. Each member can read their own review notes.

1. Create a dedicated private R2 bucket, a processing queue and a dead-letter queue. For a processing queue named `recordings`, name the other queue `recordings-failed`.
2. Set `STUDIO_SESSION_BUCKET` and `STUDIO_SESSION_QUEUE` to the bucket and processing queue names at build time. Set the Worker secret `SESSION_IDENTITIES` to the speaker mapping above or `{}`. Hosted imports use Workers AI for transcription.
3. For automatic summaries, set `STUDIO_SESSION_SUMMARIES=1` at build time and add `OPENAI_API_KEY` as a Worker secret.
4. Rebuild and deploy the workspace. In R2, create an [object creation notification](https://developers.cloudflare.com/r2/buckets/event-notifications/) to the processing queue with prefix `design-sessions/` and suffix `/manifest.json`.
5. Upload a short test call. Check playback, speaker labels and the transcript, then sign in as a viewer to confirm they can't access recordings.

| Goal | How to upload |
| --- | --- |
| Send calls directly from Discord | Follow the [recorder hosting instructions](../recorder/README.md). |
| Transcribe a local call on the hosted worker | Run `node scripts/sessions.ts upload "$id"` to send the audio, clips and manifest. |
| Share a finished local summary | Run `node scripts/sessions.ts publish "$id" --dry-run` to check the files. Remove `--dry-run` to upload the audio, saved transcription results, transcript and summary. Local review notes stay on your machine. |
| Back up a transcribed call privately | Run `node scripts/sessions.ts archive "$id"` to write to `archive/design-sessions/` outside the import rules. |

For command-line uploads, give the uploader process `R2_BUCKET`, `R2_ENDPOINT` (the account's HTTPS S3 endpoint), `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`. Restrict the key to object reads and writes in this bucket. Keep it outside the checkout. The uploader writes the manifest last and resumes an interrupted transfer if existing files match their checksums.

If processing stalls, inspect the dead-letter queue. After fixing the cause, retry the failed message. The worker saves generated responses before validating them. If a summary request has a claim file and no response, check whether the provider processed it before attempting another paid request.

## Remove a recording

In the hosted app, an owner can choose **Delete permanently**. This removes the session files, the matching R2 archive, processing records, search entries and everyone's notes. A retired ID prevents late jobs from restoring the call. If cleanup stops, choose **Retry deletion**.

Handle downloaded copies, local files, backups and Discord messages separately. The local app stores speaker metadata, search entries and review notes in `.local/preview.sqlite`. Use `bun run start --ephemeral` for a review that keeps the database in memory. The recorder still writes audio to disk.
