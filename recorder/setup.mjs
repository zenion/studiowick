import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline/promises'
import { discordId, roster } from './config.mjs'

// Keep tokens out of terminal history and prompts. Bun also reads exported
// variables, so a secret manager can supply DISCORD_BOT_TOKEN at runtime.
export async function setup(ask, path) {
  const ids = {}
  for (const [key, question] of [
    ['DISCORD_APPLICATION_ID', 'Application ID from General Information'],
    ['DISCORD_GUILD_ID', 'Server ID'],
    ['DISCORD_VOICE_CHANNEL_ID', 'Private voice channel ID'],
    ['user', 'Your Discord user ID'],
  ]) {
    const answer = (await ask(question + ' ')).trim()
    ids[key] = discordId(key, answer)
  }
  const handle = (await ask('Your track label [Host] ')).trim() || 'Host'
  if (!/^[\p{L}\p{M}\p{N} ._-]{1,64}$/u.test(handle))
    throw Error('Use letters, numbers, spaces, periods, hyphens and underscores in the label.')
  const people = JSON.stringify({ [ids.user]: handle })
  roster(people)
  const contents = [
    '# Paste the bot token here or export DISCORD_BOT_TOKEN before launch.',
    'DISCORD_BOT_TOKEN=',
    'DISCORD_APPLICATION_ID=' + ids.DISCORD_APPLICATION_ID,
    'DISCORD_GUILD_ID=' + ids.DISCORD_GUILD_ID,
    'DISCORD_VOICE_CHANNEL_ID=' + ids.DISCORD_VOICE_CHANNEL_ID,
    "RECORDER_SPEAKERS='" + people + "'",
    'RECORDER_UPLOAD=0',
    '',
  ]
  await writeFile(path, contents.join('\n'), { flag: 'wx', mode: 0o600 })
}

if (import.meta.main) {
  const path = new URL('.env', import.meta.url)
  if (existsSync(path)) {
    console.log('Keeping your existing .env. Run bun run doctor to check it.')
  } else if (!process.stdin.isTTY) {
    console.error('Use an interactive terminal or copy .env.example to .env and fill in the values.')
    process.exitCode = 1
  } else {
    console.log(
      'Create a bot at https://discord.com/developers/applications. Keep its token out of these prompts.',
    )
    console.log(
      'In Discord, enable Developer Mode under Settings > Advanced. Right-click each item to copy its ID.',
    )
    const prompt = createInterface({ input: process.stdin, output: process.stdout })
    try {
      await setup((question) => prompt.question(question), path)
      console.log('Saved recorder/.env. Add the bot token in your editor, then run bun run doctor.')
    } catch (error) {
      console.error(
        error.code === 'EEXIST' ? 'Keeping your existing .env. Run bun run doctor to check it.' : error.message,
      )
      process.exitCode = 1
    } finally {
      prompt.close()
    }
  }
}
