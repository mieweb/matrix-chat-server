import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { binary, folder } from './launcher.mjs'

const root = new URL('../', pathToFileURL(realpathSync(binary)))
const guide = new URL('docs/launcher-pairing.md', root)
const original = readFileSync(new URL('../docs/launcher-pairing.md', import.meta.url), 'utf8')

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
  assert.match(reference, /^matrix-chat .*--anon/)
  assert.match(reference, /matrix-chat --help federation/)
  assert.ok(stdout.startsWith(reference))
  assert.ok(stdout.includes(guide.href))
  assert.ok(!stdout.includes('\x1b'), 'piped help should contain only plain text')
  const { gitHead } = JSON.parse(readFileSync(new URL('package.json', root)))
  if (gitHead)
    assert.ok(
      stdout.includes(
        `https://github.com/mieweb/matrix-chat-server/blob/${gitHead}/docs/launcher-pairing.md`,
      ),
    )
  for (const flags of [['-h'], ['help'], ['--anon', '--help']])
    assert.equal(run(t, flags).stdout, stdout)
})

test('federation help prints the exact guide offline and includes its local references', (t) => {
  assert.equal(readFileSync(guide, 'utf8'), original)
  for (const flags of [
    ['--help', 'federation'],
    ['help', 'federation'],
  ])
    assert.equal(run(t, flags).stdout, original)
  for (const [, target] of original.matchAll(/\]\(([^)]+\.md)(?:#[^)]+)?\)/g))
    assert.ok(existsSync(new URL(target, guide)), target)
})

test('unknown help topics exit without starting a room', (t) => {
  const { stdout, stderr } = run(t, ['--help', 'typo'], 1)
  assert.equal(stdout, '')
  assert.match(stderr, /--help \[federation\]/)
})
