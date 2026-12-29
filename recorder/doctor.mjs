import { recorderSettings, checkFFmpeg } from './config.mjs'

try {
  const settings = recorderSettings()
  checkFFmpeg()
  console.log(
    'FFmpeg and recorder settings look good. ' +
      (settings.upload ? 'Cloud uploads are on.' : 'Audio stays on this machine.'),
  )
  console.log('This check runs offline. Run bun run register once, then bun start to connect.')
} catch (error) {
  console.error(error.message + ' Check recorder/.env against .env.example and see recorder/README.md.')
  process.exitCode = 1
}
