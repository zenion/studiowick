import { REST, Routes, SlashCommandBuilder } from 'discord.js'
import { discordId, required } from './config.mjs'

const rest = new REST().setToken(required('DISCORD_BOT_TOKEN'))
const route = Routes.applicationGuildCommands(discordId('DISCORD_APPLICATION_ID'), discordId('DISCORD_GUILD_ID'))
const commands = [
  new SlashCommandBuilder()
    .setName('start')
    .setDescription('Ask everyone in voice for permission to record')
    .addStringOption((o) => o.setName('title').setDescription('Session title').setMaxLength(140)),
  new SlashCommandBuilder().setName('stop').setDescription('Stop the Studiowick recording and save all tracks'),
]
try {
  for (const c of commands) await rest.post(route, { body: c.toJSON() })
  console.log('Registered Studiowick recording commands in the configured guild.')
} catch {
  console.error('Command registration failed. Check the dedicated app, token and guild installation.')
  process.exitCode = 1
}
