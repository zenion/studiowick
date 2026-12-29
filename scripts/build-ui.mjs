import { copyFileSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const outdir = resolve(root, '.local/bun-dist')
rmSync(outdir, { recursive: true, force: true })
const build = await Bun.build({
  entrypoints: [resolve(root, 'index.html')],
  outdir,
  target: 'browser',
  minify: true,
  splitting: true,
  define: { 'process.env.NODE_ENV': '"production"' },
})
if (!build.success) throw new AggregateError(build.logs, 'Browser build failed.')
copyFileSync(resolve(root, 'node_modules/@fontsource-variable/public-sans/LICENSE'), resolve(outdir, 'OFL.txt'))
console.log('Built the browser app in .local/bun-dist.')
