import { randomBytes, generateKeyPairSync, createPrivateKey, createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  lstatSync,
  rmSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createEventStorage, createSQLiteStorage } from '../dist/index.js'

export const secret = () => randomBytes(32).toString('base64url')
export const digest = (value) => createHash('sha256').update(value).digest('hex')
export const directory = (path) => resolve(path ?? join(homedir(), '.mxchat'))

export class UserError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

export function label(value, what) {
  const text = typeof value === 'string' ? value.trim().normalize('NFC') : ''
  if (
    !text ||
    [...text].length > 64 ||
    Buffer.byteLength(text) > 255 ||
    /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(text)
  )
    throw new UserError('Use 1–64 printable characters for the ' + what + '.')
  return text
}

export function sharedRoomTarget(value = 'Shared') {
  // Full Matrix room IDs can exceed the display-name limit.
  if (typeof value === 'string' && /^![\w-]{24}:[a-z0-9.-]{1,255}$/.test(value)) return value
  return label(value, 'shared room name')
}

function privateFolder(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const stat = lstatSync(path)
  if (
    !stat.isDirectory() ||
    (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077))
  )
    throw new UserError('Choose a private, owner-only data directory (mode 0700).')
}

// Keep the file lock across commits without holding an open transaction.
// The OS releases it on a crash, even if running.json survives.
function takeOwnership(db) {
  try {
    db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT')
  } catch (error) {
    if (error.errcode !== 5 && error.errcode !== 6) throw error // SQLITE_BUSY or SQLITE_LOCKED
    throw new UserError('Profile in use. Stop the other server or choose a different --data-dir.')
  }
}

export function openProfile({ dataDir, temporary, mode, issuer, clientId }) {
  const path = temporary ? mkdtempSync(join(tmpdir(), 'mxchat-')) : directory(dataDir)
  let db,
    running = false
  function close() {
    if (running) {
      running = false
      try {
        unlinkSync(join(path, 'running.json'))
      } catch (e) {
        if (e.code !== 'ENOENT') throw e
      }
    }
    db?.close()
    if (temporary) rmSync(path, { recursive: true, force: true })
  }
  try {
    privateFolder(path)
    db = new DatabaseSync(join(path, 'chat.sqlite'))
    takeOwnership(db)
    // Older launchers lock a separate file. Check for a live owner when
    // reopening such a profile, without creating or deleting a legacy lock.
    const legacy = join(path, 'lock.sqlite')
    if (existsSync(legacy)) {
      const previous = new DatabaseSync(legacy)
      try {
        takeOwnership(previous)
      } finally {
        previous.close()
      }
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS installation (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), name TEXT UNIQUE, key TEXT, auth TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS local_rooms (name TEXT PRIMARY KEY, id TEXT UNIQUE) STRICT;
      CREATE TABLE IF NOT EXISTS participants (id TEXT PRIMARY KEY, name TEXT) STRICT;
      CREATE TABLE IF NOT EXISTS sessions (
        credential TEXT PRIMARY KEY, account TEXT NOT NULL, expires INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS devices (
        token TEXT PRIMARY KEY, credential TEXT REFERENCES sessions(credential) ON DELETE CASCADE,
        expires INTEGER NOT NULL
      ) STRICT;
    `)
    const auth = JSON.stringify([mode, issuer, clientId])
    let install = db.prepare('SELECT * FROM installation').get()
    if (!install) {
      const name = 'chat-' + randomBytes(16).toString('hex') + '.localhost'
      const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })
      db.prepare('INSERT INTO installation VALUES (1, ?, ?, ?)').run(name, key, auth)
      install = { name, key, auth }
    }
    if (install.auth !== auth)
      throw new UserError(
        'This profile uses a different sign-in configuration. Choose a new --data-dir.',
      )
    db.prepare('DELETE FROM sessions WHERE expires <= ?').run(Date.now())
    db.prepare('DELETE FROM devices WHERE expires <= ?').run(Date.now())
    const serverName = install.name
    const owner = secret()
    return {
      path,
      db,
      serverName,
      owner,
      signingKey: createPrivateKey(install.key),
      storage: createEventStorage(createSQLiteStorage(db), serverName),
      started(url) {
        const file = join(path, 'running.json')
        rmSync(file, { force: true })
        writeFileSync(file, JSON.stringify({ url, owner }), { flag: 'wx', mode: 0o600 })
        running = true
      },
      close,
    }
  } catch (error) {
    close()
    throw error
  }
}
