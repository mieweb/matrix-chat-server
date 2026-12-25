import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isAbsolute, join, resolve } from 'node:path'

// Build from a trusted UI checkout. Only the compiled panel and CSS go to the guest.
const ui = process.env.MIEWEB_UI_PATH
if (!ui || !isAbsolute(ui) || !process.argv[2])
  throw new Error('Set MIEWEB_UI_PATH and provide an output directory for the public demo')
const target = resolve(process.argv[2])
const requireUI = createRequire(join(ui, 'package.json'))
const { build } = await import(pathToFileURL(requireUI.resolve('vite')))
const assets = await build({
  root: import.meta.dirname,
  configFile: false,
  publicDir: false,
  envFile: false,
  base: '/matrix/',
  logLevel: 'error',
  resolve: {
    alias: {
      '@panel': join(ui, 'dist/components/SuperChat/index.js'),
      '@mieweb/matrix-chat-server/revisions': fileURLToPath(
        import.meta.resolve('@mieweb/matrix-chat-server/revisions'),
      ),
      react: join(ui, 'node_modules/react'),
      'react-dom': join(ui, 'node_modules/react-dom'),
      'lucide-react': join(ui, 'node_modules/lucide-react'),
    },
  },
  define: { 'process.env.NODE_ENV': '"production"' },
  build: {
    write: false,
    sourcemap: false,
    target: 'es2022',
    rollupOptions: {
      input: join(import.meta.dirname, 'main.jsx'),
      output: { entryFileNames: 'panel.js', chunkFileNames: '[name]-[hash].js' },
    },
  },
})
await mkdir(target, { recursive: true })
for (const file of [assets].flat().flatMap((result) => result.output)) {
  if (file.type === 'chunk') await writeFile(join(target, file.fileName), file.code)
}
const styles = await readFile(join(ui, 'dist/styles.css'), 'utf8')
const local = await readFile(new URL('style.css', import.meta.url), 'utf8')
await writeFile(join(target, 'panel.css'), styles + '\n' + local)
await writeFile(
  join(target, 'index.html'),
  `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>SuperChat · Matrix</title><link rel="icon" href="data:,">
<link rel="stylesheet" href="/matrix/panel.css"></head>
<body><div id="root"><p role="status">Opening sample chats…</p></div>
<script type="module" src="/matrix/panel.js"></script></body></html>`,
)
