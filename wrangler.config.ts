import { defineWranglerConfig } from 'wrangler/experimental-config'

export default defineWranglerConfig({
  assetsDirectory: './.local/bun-dist',
  minify: true,
  uploadSourceMaps: true,
  types: { generate: false },
})
