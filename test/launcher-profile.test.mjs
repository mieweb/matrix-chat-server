import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { binary, folder, startWithEnv } from './launcher.mjs'

const profileModule = new URL('profile.mjs', pathToFileURL(realpathSync(binary)))
const { openProfile } = await import(profileModule)

test('the default home and a custom data directory each use one independent database', async (t) => {
  const home = folder(t)
  const env = { HOME: home, USERPROFILE: home }
  const flags = ['--anon', '--port', '0']
  const path = join(home, '.mxchat')
  const custom = join(home, 'another profile')
  const local = await startWithEnv(t, env, ...flags)
  assert.equal(local.path, path)
  const alice = await local.session({ name: 'Alice' })
  const other = await startWithEnv(t, env, ...flags, '--data-dir', custom)
  assert.equal(other.path, custom)
  assert.equal((await other.session({}, alice.credential)).status, 401)
  await other.stop()
  await local.stop()
  for (const dir of [path, custom])
    assert.deepEqual(
      readdirSync(dir).filter((file) => file.endsWith('.sqlite')),
      ['chat.sqlite'],
    )
  const reopened = await startWithEnv(t, env, ...flags, '--data-dir', path)
  assert.equal((await reopened.session({}, alice.credential)).user_id, alice.user_id)
})

test('a killed owner leaves durable data and a stale running file, but no live lock', (t) => {
  const dataDir = folder(t)
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { openProfile } from ${JSON.stringify(profileModule.href)}
    const profile = openProfile({ dataDir: process.argv[1], mode: 'anon' })
    profile.started('http://127.0.0.1:1111/')
    profile.db.exec("INSERT INTO participants VALUES ('alice', 'Alice')")
    process.kill(process.pid, 'SIGKILL')
  `,
      dataDir,
    ],
    { encoding: 'utf8', timeout: 10000 },
  )
  assert.ifError(child.error)
  assert.equal(child.signal, 'SIGKILL', child.stderr)
  const file = join(dataDir, 'running.json')
  assert.ok(existsSync(file))
  const profile = openProfile({ dataDir, mode: 'anon' })
  try {
    assert.equal(profile.db.prepare('SELECT name FROM participants').get().name, 'Alice')
    profile.started('http://127.0.0.1:2222/')
    assert.equal(JSON.parse(readFileSync(file)).owner, profile.owner)
  } finally {
    profile.close()
  }
  assert.ok(!existsSync(file))
})

test('an old launcher must release its profile before mxchat may use it', (t) => {
  const dataDir = folder(t)
  const legacy = new DatabaseSync(join(dataDir, 'lock.sqlite'))
  legacy.exec('BEGIN EXCLUSIVE')
  try {
    assert.throws(() => openProfile({ dataDir, mode: 'anon' }), /Profile in use/)
  } finally {
    legacy.close()
  }
  const profile = openProfile({ dataDir, mode: 'anon' })
  profile.close()
})
