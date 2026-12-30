import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isAbsolute, join, resolve } from 'node:path'

// Build from a trusted UI checkout. Only the compiled panel and CSS go to the guest.
export async function buildPanel({ root, target, base, title, status, includeLicenses = false }) {
  const ui = process.env.MIEWEB_UI_PATH
  if (!ui || !isAbsolute(ui)) throw new Error('Set MIEWEB_UI_PATH to a trusted, built UI checkout')
  const requireUI = createRequire(join(ui, 'package.json'))
  const { build } = await import(pathToFileURL(requireUI.resolve('vite')))
  const assets = await build({
    root,
    configFile: false,
    publicDir: false,
    envFile: false,
    base,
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
      license: includeLicenses && { fileName: 'licenses.md' },
      sourcemap: false,
      target: 'es2022',
      rollupOptions: {
        input: join(root, 'main.jsx'),
        output: { entryFileNames: 'panel.js', inlineDynamicImports: true },
      },
    },
  })
  await mkdir(target, { recursive: true })
  const files = [assets].flat().flatMap((result) => result.output)
  if (includeLicenses) {
    const report = files.find((file) => file.fileName === 'licenses.md')
    if (!report?.source) throw new Error('Missing browser license report from Vite')
    await writeFile(join(target, report.fileName), report.source)
  }
  for (const file of files) {
    if (file.type === 'chunk') await writeFile(join(target, file.fileName), file.code)
  }
  const styles = await readFile(join(ui, 'dist/styles.css'), 'utf8')
  const local = await readFile(new URL('style.css', import.meta.url), 'utf8')
  const extra = root === import.meta.dirname ? '' : await readFile(join(root, 'style.css'), 'utf8')
  await writeFile(join(target, 'panel.css'), [styles, local, extra].join('\n'))
  await writeFile(
    join(target, 'index.html'),
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${title}</title><link rel="icon" href="data:,">
<link rel="stylesheet" href="${base}panel.css"></head>
<body><div id="root"><p role="status">${status}</p></div>
<script type="module" src="${base}panel.js"></script></body></html>`,
  )
}

// Node 24.0 and 24.1 predate import.meta.main.
if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  if (!process.argv[2]) throw new Error('Provide an output directory for the public demo')
  await buildPanel({
    root: import.meta.dirname,
    target: resolve(process.argv[2]),
    base: '/matrix/',
    title: 'SuperChat · Matrix',
    status: 'Opening sample chats…',
  })
}
