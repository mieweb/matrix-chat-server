// Keep the embedded library independent. Only this explicit private build
// packages a browser, CLI and compiled server together.
import { execFileSync } from 'node:child_process'
import {
  cpSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { sourceRevision, sourceUrl } from '../cli/help.mjs'

const { version, engines, dependencies, devDependencies } = JSON.parse(readFileSync('package.json'))
const stage = mkdtempSync(join(tmpdir(), 'mxchat-pack-'))
try {
  const manifest = {
    name: 'mxchat',
    version,
    engines,
    gitHead: sourceRevision(),
    private: true,
    type: 'module',
    license: 'UNLICENSED',
    dependencies: { ...dependencies, 'openid-client': devDependencies['openid-client'] },
    bundledDependencies: [...Object.keys(dependencies), 'openid-client'],
    bin: { mxchat: 'cli/mxchat.mjs' },
  }
  // SuperChat comes from a built checkout. Its CSS bypasses Vite's JS bundle.
  const ui = process.env.MIEWEB_UI_PATH
  cpSync(join(ui, 'LICENSE'), join(stage, 'LICENSES/mieweb-ui.txt'))
  cpSync(join(ui, 'node_modules/tailwindcss/LICENSE'), join(stage, 'LICENSES/tailwindcss.txt'))
  cpSync('dist/browser/licenses.md', join(stage, 'LICENSES/browser.md'))
  // Sibling guides stay available offline. Only links out of docs/ need
  // the source checkout. Builds from a source archive lack Git metadata.
  mkdirSync(join(stage, 'docs'))
  const source = sourceUrl('', manifest.gitHead)
  for (const path of globSync('docs/*.md')) {
    const markdown = readFileSync(path, 'utf8').replaceAll('](../', '](' + source)
    writeFileSync(join(stage, path), markdown)
  }
  writeFileSync(join(stage, 'package.json'), JSON.stringify(manifest, null, 2))
  // The CLI must install without registry access. Stage the locked OIDC,
  // image processing and HTML parser packages and their dependencies, including license files.
  for (const name of [
    ...manifest.bundledDependencies,
    'jose',
    'oauth4webapi',
    'entities',
    '@cf-wasm/internals',
  ]) {
    const path = join('node_modules', name)
    cpSync(path, join(stage, path), { recursive: true })
  }
  cpSync('cli', join(stage, 'cli'), {
    recursive: true,
    filter: (path) => path === 'cli' || path.endsWith('.mjs'),
  })
  // Only ship compiled files with a matching source in this checkout.
  for (const source of globSync('**/*.ts', { cwd: 'src' })) {
    if (source.endsWith('.d.ts')) continue
    const path = join('dist', source.slice(0, -3) + '.js')
    cpSync(path, join(stage, path))
  }
  for (const file of ['index.html', 'panel.css', 'panel.js'])
    cpSync(join('dist/browser', file), join(stage, 'dist/browser', file))
  execFileSync(
    'npm',
    ['pack', '--silent', '--ignore-scripts', '--pack-destination', process.cwd()],
    { cwd: stage, stdio: 'inherit' },
  )
} finally {
  rmSync(stage, { recursive: true, force: true })
}
