import { UserError } from './profile.mjs'

// An approval is scoped to two accounts in one room. Transport pauses and
// revocations are server-wide because the durable queue is per destination.
export function records(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS launcher_links (
      room TEXT, local TEXT, remote TEXT, data TEXT NOT NULL,
      PRIMARY KEY(room, local, remote)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS launcher_seen (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS launcher_revoked (server TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS launcher_paused (server TEXT PRIMARY KEY);
  `)
  function save(link) {
    db.prepare(
      `INSERT INTO launcher_links VALUES (?,?,?,?)
      ON CONFLICT(room,local,remote) DO UPDATE SET data=excluded.data`,
    ).run(link.roomId, link.local.userId, link.remote.userId, JSON.stringify(link))
  }
  function pause(name, value) {
    db.prepare(
      value
        ? 'INSERT OR IGNORE INTO launcher_paused VALUES (?)'
        : 'DELETE FROM launcher_paused WHERE server=?',
    ).run(name)
  }
  // Older approvals cover only the two original people. Never opt them in
  // to disclosing their addresses to additional members during migration.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='launcher_pair'").get()) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const link = JSON.parse(
        db.prepare('SELECT data FROM launcher_pair WHERE id=1').get()?.data ?? 'null',
      )
      if (link) {
        if (link.paused) pause(link.remote.serverName, true)
        save(link)
      }
      db.exec('DROP TABLE launcher_pair; COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  return {
    load: () =>
      db
        .prepare('SELECT data FROM launcher_links ORDER BY rowid')
        .all()
        .map(({ data }) => JSON.parse(data)),
    save,
    pause,
    saveAll(links) {
      db.exec('BEGIN IMMEDIATE')
      try {
        links.forEach(save)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    drop(link) {
      db.prepare('DELETE FROM launcher_links WHERE room=? AND local=? AND remote=?').run(
        link.roomId,
        link.local.userId,
        link.remote.userId,
      )
    },
    consume({ nonce, expires }) {
      db.prepare('DELETE FROM launcher_seen WHERE expires<=?').run(Date.now())
      if (
        !db.prepare('INSERT OR IGNORE INTO launcher_seen VALUES (?,?)').run(nonce, expires).changes
      )
        throw new UserError('This pairing offer was already used')
    },
    paused: (name) => !!db.prepare('SELECT 1 FROM launcher_paused WHERE server=?').get(name),
    revokedServers: () =>
      new Set(
        db
          .prepare('SELECT server FROM launcher_revoked')
          .all()
          .map((row) => row.server),
      ),
    revoked: (name) => !!db.prepare('SELECT 1 FROM launcher_revoked WHERE server=?').get(name),
    revoke: (name) => db.prepare('INSERT OR IGNORE INTO launcher_revoked VALUES (?)').run(name),
  }
}

export function select(links, { roomName, peer, member, selected }) {
  const matches = links.filter(
    (link) =>
      (!selected || link.fingerprint === selected) &&
      (!peer || peer === link.remote.serverName) &&
      (!member || member === link.remote.userId) &&
      (!roomName || roomName === link.roomName || roomName === link.roomId),
  )
  if (roomName && new Set(matches.map((link) => link.roomId)).size > 1)
    throw new UserError('Several rooms have this name. Use --room with the room ID.')
  return matches
}
