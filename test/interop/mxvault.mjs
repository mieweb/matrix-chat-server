// Run against both locally packed names, without a registry dependency on an unreleased build.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

const archives = process.argv.slice(2)
if (archives.length !== 2 || !archives.every((name) => name.endsWith('.tgz')))
  throw Error('Pass the MXVault and PulseVault tarballs from npm run pack:packages')

test('a packed mxchat server shares a private attachment using either Vault package', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'mxchat-vault-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const [pkg] = JSON.parse(
    execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', cwd]),
  )
  const manifest = join(cwd, 'package.json')
  await writeFile(manifest, JSON.stringify({ private: true, type: 'module' }))
  execFileSync(
    'npm',
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--prefer-offline',
      join(cwd, pkg.filename),
      ...archives.map((name) => resolve(name)),
      'fastify@5.12.10',
    ],
    { cwd },
  )
  const modulePath = join(cwd, 'consumer.mjs')
  await writeFile(modulePath, 'export const load = name => import(name)')
  const { load } = await import(pathToFileURL(modulePath))
  const { createMatrixServer, createMemoryStorage, mxcDownloadPath } = await load(
    '@mieweb/matrix-chat-server',
  )
  const { default: Fastify } = await load('fastify')
  for (const pkg of ['@mieweb/mxvault', '@mieweb/pulsevault']) {
    const { mxVault, createLocalStorage } = await load(pkg)
    const { createMXVaultMedia } = await load(pkg + '/media')
    const app = Fastify()
    t.after(() => app.close())
    const storage = createLocalStorage({ workspaceDir: join(cwd, pkg) })
    const maxUploadSize = 2 * 1024 * 1024
    await app.register(mxVault, { storage, maxUploadSize })
    const chat = createMatrixServer({
      serverName: 'chat.example',
      storage: createMemoryStorage(),
      identity: { authenticate: (id) => ({ id }), isActive: () => true },
      media: { store: createMXVaultMedia(storage), maxUploadSize },
    })
    await app.register(chat.fastify())
    const capabilities = await app.inject('/mxvault/capabilities')
    assert.equal(capabilities.statusCode, 200)
    assert.deepEqual((await app.inject('/pulsevault/capabilities')).json(), capabilities.json())
    async function device(id) {
      const { access_token } = await chat.exchange(id)
      return (method, url, payload, type = 'application/json') =>
        app.inject({
          method,
          url,
          payload,
          headers: { authorization: 'Bearer ' + access_token, 'content-type': type },
        })
    }
    const alice = await device('alice')
    const bob = await device('bob')
    const bytes = randomBytes(1024 * 1024 + 123)
    const uploaded = await alice(
      'POST',
      '/_matrix/media/v3/upload?filename=demo.png',
      bytes,
      'image/png',
    )
    assert.equal(uploaded.statusCode, 200)
    const url = uploaded.json().content_uri
    const path = mxcDownloadPath(url)
    assert.equal((await bob('GET', path)).statusCode, 404)
    const api = '/_matrix/client/v3/'
    const room = (await alice('POST', api + 'createRoom', { invite: ['@bob:chat.example'] })).json()
      .room_id
    assert.equal((await bob('POST', api + 'join/' + room, {})).statusCode, 200)
    const roomPath = api + 'rooms/' + room
    const sent = await alice('PUT', roomPath + '/send/m.room.message/image', {
      body: 'demo.png',
      msgtype: 'm.image',
      url,
    })
    assert.equal(sent.statusCode, 200)
    const download = await bob('GET', path)
    assert.equal(download.statusCode, 200)
    assert.deepEqual(download.rawPayload, bytes)
    const redacted = await alice(
      'PUT',
      roomPath + '/redact/' + sent.json().event_id + '/delete',
      {},
    )
    assert.equal(redacted.statusCode, 200)
    assert.equal((await bob('GET', path)).statusCode, 404)
  }
})
