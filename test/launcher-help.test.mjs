import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { binary, folder } from './launcher.mjs'

const root = new URL('../', pathToFileURL(realpathSync(binary)))
const guide = new URL('docs/launcher-pairing.md', root)

function run(t, flags, status = 0) {
  const cwd = folder(t)
  const result = spawnSync(process.execPath, [binary, ...flags], {
    cwd,
    env: { ...process.env, HOME: cwd, USERPROFILE: cwd },
    encoding: 'utf8',
    timeout: 10000,
  })
  assert.ifError(result.error)
  assert.equal(result.status, status, result.stderr)
  assert.deepEqual(readdirSync(cwd), [], 'help created a profile')
  return result
}

test('short help comes from the manual and links to the installed guide', (t) => {
  const { stdout } = run(t, ['--help'])
  const manual = readFileSync(new URL('../docs/launcher.md', import.meta.url), 'utf8')
  const reference = manual.split('```text\n')[1].split('```')[0]
  assert.match(reference, /^mxchat .*--anon/)
  assert.match(reference, /mxchat --help federation/)
  assert.ok(stdout.startsWith(reference))
  assert.ok(stdout.includes(guide.href))
  assert.ok(!stdout.includes('\x1b'), 'piped help should contain only plain text')
  const { gitHead, name, bin } = JSON.parse(readFileSync(new URL('package.json', root)))
  if (process.env.MATRIX_CHAT_BINARY) {
    assert.equal(name, 'mxchat')
    assert.deepEqual(bin, { mxchat: 'cli/mxchat.mjs' })
  }
  if (gitHead)
    assert.ok(
      stdout.includes(
        `https://github.com/mieweb/matrix-chat-server/blob/${gitHead}/docs/launcher-pairing.md`,
      ),
    )
  for (const flags of [['-h'], ['help'], ['--anon', '--help']])
    assert.equal(run(t, flags).stdout, stdout)
})

test('federation help prints the installed guide verbatim offline', (t) => {
  const installed = readFileSync(guide, 'utf8')
  for (const flags of [
    ['--help', 'federation'],
    ['help', 'federation'],
  ])
    assert.equal(run(t, flags).stdout, installed)
})

test('local guide links resolve and checkout-only links use the packaged revision', () => {
  const source = new URL('../docs/', import.meta.url)
  const { gitHead } = JSON.parse(readFileSync(new URL('package.json', root)))
  const base = `https://github.com/mieweb/matrix-chat-server/blob/${gitHead ?? 'main'}/`
  for (const name of readdirSync(source).filter((file) => file.endsWith('.md'))) {
    const file = new URL('docs/' + name, root)
    const markdown = readFileSync(file, 'utf8')
    for (const [, target] of markdown.matchAll(/\]\(([^)]+)\)/g)) {
      const url = new URL(target, file)
      if (url.protocol === 'file:') assert.ok(existsSync(url), name + ' → ' + target)
    }
    // Reversing the GitHub prefix must recover every original link, including fragments.
    const original = readFileSync(new URL(name, source), 'utf8')
    assert.equal(markdown.replaceAll('](' + base, '](../'), original, name)
  }
})

test('unknown help topics exit without starting a room', (t) => {
  const { stdout, stderr } = run(t, ['--help', 'typo'], 1)
  assert.equal(stdout, '')
  assert.match(stderr, /--help \[federation\]/)
})
