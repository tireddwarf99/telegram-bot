import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function parseHeaders(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export class Database {
  constructor(path) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.sqlite = new DatabaseSync(path);
    this.sqlite.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS users (
        user_id INTEGER PRIMARY KEY, username TEXT, first_name TEXT,
        joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        is_banned INTEGER NOT NULL DEFAULT 0, last_seen TEXT,
        is_reachable INTEGER NOT NULL DEFAULT 1,
        is_private INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS cache (
        video_id TEXT PRIMARY KEY, source_url TEXT NOT NULL, video_url TEXT NOT NULL,
        title TEXT, author TEXT, duration INTEGER, music_url TEXT, thumbnail TEXT, provider TEXT,
        is_hd INTEGER NOT NULL DEFAULT 0, file_id TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, file_kind TEXT, headers TEXT
      );
      CREATE INDEX IF NOT EXISTS cache_source_url ON cache (source_url);
      CREATE INDEX IF NOT EXISTS cache_age ON cache (created_at);
    `);

    const userColumns = new Set(this.sqlite.prepare('PRAGMA table_info(users)').all().map(({ name }) => name));
    if (!userColumns.has('is_reachable')) this.sqlite.exec('ALTER TABLE users ADD COLUMN is_reachable INTEGER NOT NULL DEFAULT 1');
    if (!userColumns.has('is_private')) this.sqlite.exec('ALTER TABLE users ADD COLUMN is_private INTEGER NOT NULL DEFAULT 0');

    const cacheColumns = new Set(this.sqlite.prepare('PRAGMA table_info(cache)').all().map(({ name }) => name));
    if (!cacheColumns.has('is_hd')) this.sqlite.exec('ALTER TABLE cache ADD COLUMN is_hd INTEGER NOT NULL DEFAULT 0');
    if (!cacheColumns.has('file_kind')) this.sqlite.exec('ALTER TABLE cache ADD COLUMN file_kind TEXT');
    if (!cacheColumns.has('headers')) this.sqlite.exec('ALTER TABLE cache ADD COLUMN headers TEXT');

    this.stmts = {
      trackUser: this.sqlite.prepare(`
        INSERT INTO users (user_id, username, first_name, last_seen, is_reachable, is_private)
        VALUES (?, ?, ?, CURRENT_TIMESTAMP, 1, ?) ON CONFLICT(user_id) DO UPDATE SET
          username = excluded.username, first_name = excluded.first_name, last_seen = excluded.last_seen,
          is_reachable = 1,
          is_private = CASE WHEN excluded.is_private = 1 THEN 1 ELSE users.is_private END
      `),
      isBanned: this.sqlite.prepare('SELECT is_banned FROM users WHERE user_id = ?'),
      unban: this.sqlite.prepare('UPDATE users SET is_banned = 0 WHERE user_id = ?'),
      ban: this.sqlite.prepare(`
        INSERT INTO users (user_id, is_banned) VALUES (?, 1)
        ON CONFLICT(user_id) DO UPDATE SET is_banned = excluded.is_banned
      `),
      markUnreachable: this.sqlite.prepare('UPDATE users SET is_reachable = 0 WHERE user_id = ?'),
      userIds: this.sqlite.prepare('SELECT user_id FROM users WHERE is_banned = 0 AND is_reachable = 1 AND is_private = 1 AND last_seen IS NOT NULL'),
      getCache: this.sqlite.prepare(`
        SELECT * FROM cache WHERE unixepoch('now') - unixepoch(created_at) <= ?
          AND (video_id = ? OR source_url = ?)
        ORDER BY video_id = ? DESC, created_at DESC LIMIT 1
      `),
      saveCache: this.sqlite.prepare(`
        INSERT INTO cache (video_id, source_url, video_url, title, author, duration, music_url,
          thumbnail, provider, is_hd, headers) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(video_id) DO UPDATE SET source_url = excluded.source_url, video_url = excluded.video_url,
          title = excluded.title, author = excluded.author, duration = excluded.duration, music_url = excluded.music_url,
          thumbnail = excluded.thumbnail, provider = excluded.provider, is_hd = excluded.is_hd,
          headers = excluded.headers, file_id = NULL, file_kind = NULL,
          created_at = CURRENT_TIMESTAMP
      `),
      saveFile: this.sqlite.prepare('UPDATE cache SET file_id = ?, file_kind = ? WHERE video_id = ?'),
      forgetFile: this.sqlite.prepare('UPDATE cache SET file_id = NULL, file_kind = NULL WHERE video_id = ? AND file_id = ?'),
      pruneCache: this.sqlite.prepare("DELETE FROM cache WHERE unixepoch('now') - unixepoch(created_at) > ?"),
      clearCache: this.sqlite.prepare('DELETE FROM cache'),
    };
  }

  trackUser(user, isPrivate = true) {
    this.stmts.trackUser.run(user.id, user.username ?? null, user.first_name ?? null, Number(Boolean(isPrivate)));
  }

  isBanned(id) {
    return Boolean(this.stmts.isBanned.get(id)?.is_banned);
  }

  setBanned(id, banned) {
    if (!banned) {
      this.stmts.unban.run(id);
      return;
    }
    this.stmts.ban.run(id);
  }

  markUnreachable(id) {
    this.stmts.markUnreachable.run(id);
  }

  userIds() {
    return this.stmts.userIds.all().map(({ user_id }) => user_id);
  }

  getCache(id, ttl, source) {
    if (!ttl) return null;
    const row = this.stmts.getCache.get(ttl, id, source ?? null, id);
    if (!row) return null;
    return {
      id: row.video_id, url: row.video_url, title: row.title, author: row.author, duration: row.duration,
      music: row.music_url, thumbnail: row.thumbnail, provider: row.provider ?? 'cache',
      hd: Boolean(row.is_hd), fileId: row.file_id, fileKind: row.file_kind ?? 'video',
      headers: parseHeaders(row.headers),
    };
  }

  saveCache(source, video) {
    const headers = video.headers && Object.keys(video.headers).length ? JSON.stringify(video.headers) : null;
    this.stmts.saveCache.run(video.id, source, video.url, video.title ?? null, video.author ?? null, video.duration ?? null,
      video.music ?? null, video.thumbnail ?? null, video.provider, Number(video.hd), headers);
  }

  saveFile(id, fileId, kind) {
    this.stmts.saveFile.run(fileId, kind, id);
  }

  forgetFile(id, fileId) {
    this.stmts.forgetFile.run(id, fileId);
  }

  pruneCache(ttl) {
    if (!ttl) return this.clearCache();
    return this.stmts.pruneCache.run(ttl).changes;
  }

  clearCache() {
    return this.stmts.clearCache.run().changes;
  }

  close() {
    this.sqlite.close();
  }
}
