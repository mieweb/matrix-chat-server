// Keep the embedded library independent. Only this explicit private build
// packages a browser, CLI and compiled server together.
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const { version, engines } = JSON.parse(readFileSync('package.json'))
const stage = mkdtempSync(join(tmpdir(), 'matrix-chat-pack-'))
try {
  const manifest = {
    name: 'matrix-chat',
    version,
    engines,
    private: true,
    type: 'module',
    license: 'UNLICENSED',
    bin: { 'matrix-chat': 'cli/matrix-chat.mjs' },
  }
  writeFileSync(join(stage, 'package.json'), JSON.stringify(manifest, null, 2))
  cpSync('cli', join(stage, 'cli'), {
    recursive: true,
    filter: (path) => path === 'cli' || path.endsWith('.mjs'),
  })
  cpSync('dist', join(stage, 'dist'), {
    recursive: true,
    filter: (path) => !path.endsWith('.d.ts') && path !== 'dist/browser',
  })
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
