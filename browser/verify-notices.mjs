import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

test('installed private mxchat includes SuperChat, CSS, browser, parser, image and OIDC notices', () => {
  const root = dirname(dirname(realpathSync(process.env.MATRIX_CHAT_BINARY)))
  const installed = (path) => readFileSync(join(root, path), 'utf8')
  const ui = (path) => readFileSync(join(process.env.MIEWEB_UI_PATH, path), 'utf8')
  const manifest = JSON.parse(installed('package.json'))
  assert.equal(manifest.name, 'mxchat')
  assert.equal(manifest.private, true)
  assert.equal(manifest.license, 'UNLICENSED')
  assert.equal(installed('LICENSES/mieweb-ui.txt'), ui('LICENSE'))
  assert.equal(installed('LICENSES/tailwindcss.txt'), ui('node_modules/tailwindcss/LICENSE'))
  const browser = installed('LICENSES/browser.md')
  assert.match(browser, /^## react - /m)
  assert.match(browser, /^## react-dom - /m)
  for (const name of ['parse5', 'entities', 'image-size']) {
    const path = join('node_modules', name, 'LICENSE')
    assert.equal(installed(path), readFileSync(path, 'utf8'))
  }
  for (const name of [
    'openid-client',
    'jose',
    'oauth4webapi',
    '@cf-wasm/photon',
    '@cf-wasm/internals',
  ]) {
    const path = join('node_modules', name, 'LICENSE.md')
    assert.equal(installed(path), readFileSync(path, 'utf8'))
  }
})
