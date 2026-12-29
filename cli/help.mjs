import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

const root = new URL('../', import.meta.url)
const manual = new URL('docs/launcher.md', root)
const guidePath = 'docs/launcher-pairing.md'
const guide = new URL(guidePath, root)

// Only look up Git in a source checkout. Offline installations carry their
// revision in package.json and can always display the local Markdown.
export function sourceRevision() {
  if (!existsSync(new URL('.git', root))) return
  const revision = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  }).stdout?.trim()
  if (/^[a-f0-9]{40}$/.test(revision)) return revision
}

export function sourceUrl(path, revision = 'main') {
  return `https://github.com/mieweb/matrix-chat-server/blob/${revision}/${path}`
}

function link(title, url) {
  if (!process.stdout.isTTY || process.env.TERM === 'dumb' || process.env.NO_COLOR)
    return title + '\n' + url
  return `\x1b]8;;${url}\x1b\\${title}\x1b]8;;\x1b\\`
}

export function showHelp(topic) {
  if (topic === 'federation') {
    process.stdout.write(readFileSync(guide))
    return
  }
  const reference = readFileSync(manual, 'utf8').match(/^```text\r?\n([\s\S]*?)^```\r?$/m)
  if (!reference) throw new Error('Missing launcher command reference')
  process.stdout.write(reference[1])
  const { gitHead } = JSON.parse(readFileSync(new URL('package.json', root)))
  const revision = gitHead ?? sourceRevision()
  console.log('\n' + link('Open the installed Markdown guide', guide.href))
  if (revision) console.log(link('Read on GitHub', sourceUrl(guidePath, revision)))
}
