import { join } from 'node:path'
import { buildPanel } from '../examples/superchat/build.mjs'

await buildPanel({
  root: import.meta.dirname,
  target: join(import.meta.dirname, '../dist/browser'),
  base: '/',
  title: 'SuperChat',
  includeLicenses: true,
  status: 'Opening room…',
})
