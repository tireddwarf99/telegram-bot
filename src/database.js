import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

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
        is_banned INTEGER NOT NULL DEFAULT 0, last_seen TEXT
      );
      CREATE TABLE IF NOT EXISTS downloads (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(user_id),
        video_id TEXT, url TEXT NOT NULL, provider TEXT, status TEXT NOT NULL, error TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS cache (
        video_id TEXT PRIMARY KEY, source_url TEXT NOT NULL, video_url TEXT NOT NULL,
        title TEXT, author TEXT, duration INTEGER, music_url TEXT, thumbnail TEXT, provider TEXT,
        is_hd INTEGER NOT NULL DEFAULT 0, file_id TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, file_kind TEXT
      );
      CREATE TABLE IF NOT EXISTS statistics (key TEXT PRIMARY KEY, value INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS cache_source_url ON cache (source_url);
      INSERT OR IGNORE INTO statistics (key) VALUES
        ('total_downloads'), ('total_failed'), ('total_users'), ('cache_hits');
    `);
    this.statements = new Map();
    if (!this.prepare('PRAGMA table_info(users)').all().some(column => column.name === 'is_reachable')) {
      this.sqlite.exec('ALTER TABLE users ADD COLUMN is_reachable INTEGER NOT NULL DEFAULT 1');
    }
    this.sqlite.exec('CREATE INDEX IF NOT EXISTS downloads_age ON downloads(created_at); CREATE INDEX IF NOT EXISTS cache_age ON cache(created_at)');
    const columns = new Set(this.prepare('PRAGMA table_info(cache)').all().map(({ name }) => name));
    if (!columns.has('is_hd')) this.sqlite.exec('ALTER TABLE cache ADD COLUMN is_hd INTEGER NOT NULL DEFAULT 0');
    if (!columns.has('file_kind')) this.sqlite.exec('ALTER TABLE cache ADD COLUMN file_kind TEXT');
  }

  prepare(sql) {
    if (!this.statements.has(sql)) this.statements.set(sql, this.sqlite.prepare(sql));
    return this.statements.get(sql);
  }

  prune(ttl, days) {
    this.prepare("DELETE FROM cache WHERE created_at < datetime('now', ?)").run(`-${ttl} seconds`);
    this.prepare("DELETE FROM downloads WHERE created_at < datetime('now', ?)").run(`-${days} days`);
  }

  markUnreachable(id) {
    this.prepare('UPDATE users SET is_reachable = 0 WHERE user_id = ?').run(id);
  }

  transaction(action) {
    this.sqlite.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.sqlite.exec('COMMIT');
      return result;
    } catch (error) {
      this.sqlite.exec('ROLLBACK');
      throw error;
    }
  }

  increment(key) {
    this.prepare('UPDATE statistics SET value = value + 1 WHERE key = ?').run(key);
  }

  trackUser(user) {
    this.transaction(() => {
      const registered = this.prepare('SELECT last_seen FROM users WHERE user_id = ?').get(user.id)?.last_seen;
      this.prepare(`
        INSERT INTO users (user_id, username, first_name, last_seen)
        VALUES (?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(user_id) DO UPDATE SET
          username = excluded.username, first_name = excluded.first_name, last_seen = excluded.last_seen, is_reachable = 1
      `).run(user.id, user.username ?? null, user.first_name ?? null);
      if (!registered) this.increment('total_users');
    });
  }

  isBanned(id) {
    return Boolean(this.prepare('SELECT is_banned FROM users WHERE user_id = ?').get(id)?.is_banned);
  }

  setBanned(id, banned) {
    if (!banned) {
      this.prepare('UPDATE users SET is_banned = 0 WHERE user_id = ?').run(id);
      return;
    }
    this.prepare(`
      INSERT INTO users (user_id, is_banned) VALUES (?, 1)
      ON CONFLICT(user_id) DO UPDATE SET is_banned = excluded.is_banned
    `).run(id);
  }

  userIds() {
    return this.prepare('SELECT user_id FROM users WHERE is_banned = 0 AND is_reachable = 1 AND last_seen IS NOT NULL')
      .all().map(({ user_id }) => user_id);
  }

  record(userId, url, video, status, error = null) {
    this.transaction(() => {
      this.prepare(`
        INSERT INTO downloads (user_id, url, video_id, provider, status, error) VALUES (?, ?, ?, ?, ?, ?)
      `).run(userId, url, video?.id ?? null, video?.provider ?? null, status, error);
      this.increment(status === 'success' ? 'total_downloads' : 'total_failed');
    });
  }

  getCache(id, ttl, source) {
    if (!ttl) return null;
    const row = this.prepare(`
      SELECT * FROM cache WHERE unixepoch('now') - unixepoch(created_at) <= ?
        AND (video_id = ? OR source_url = ?)
      ORDER BY video_id = ? DESC, created_at DESC LIMIT 1
    `).get(ttl, id, source ?? null, id);
    if (!row) return null;
    this.increment('cache_hits');
    return {
      id: row.video_id, url: row.video_url, title: row.title, author: row.author, duration: row.duration,
      music: row.music_url, thumbnail: row.thumbnail, provider: row.provider ?? 'cache',
      hd: Boolean(row.is_hd), fileId: row.file_id, fileKind: row.file_kind ?? 'video',
    };
  }

  saveCache(source, video) {
    this.prepare(`
      INSERT INTO cache (video_id, source_url, video_url, title, author, duration, music_url,
        thumbnail, provider, is_hd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(video_id) DO UPDATE SET source_url = excluded.source_url, video_url = excluded.video_url,
        title = excluded.title, author = excluded.author, duration = excluded.duration, music_url = excluded.music_url,
        thumbnail = excluded.thumbnail, provider = excluded.provider, is_hd = excluded.is_hd,
        file_id = CASE WHEN cache.video_url = excluded.video_url THEN cache.file_id END,
        file_kind = CASE WHEN cache.video_url = excluded.video_url THEN cache.file_kind END,
        created_at = CURRENT_TIMESTAMP
    `).run(video.id, source, video.url, video.title ?? null, video.author ?? null, video.duration ?? null,
      video.music ?? null, video.thumbnail ?? null, video.provider, Number(video.hd));
  }

  saveFile(id, fileId, kind) {
    this.prepare('UPDATE cache SET file_id = ?, file_kind = ? WHERE video_id = ?').run(fileId, kind, id);
  }

  forgetFile(id, fileId) {
    this.prepare('UPDATE cache SET file_id = NULL, file_kind = NULL WHERE video_id = ? AND file_id = ?')
      .run(id, fileId);
  }

  clearCache() {
    return this.prepare('DELETE FROM cache').run().changes;
  }

  stats() {
    return {
      ...Object.fromEntries(this.prepare('SELECT key, value FROM statistics').all()
        .map(({ key, value }) => [key, value])),
      ...this.prepare(`
        SELECT COUNT(last_seen) AS registered_users,
          COUNT(CASE WHEN is_banned = 1 THEN 1 END) AS banned_users FROM users
      `).get(),
    };
  }

  close() {
    this.sqlite.close();
  }
}
