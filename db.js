const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');

const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const db = new DatabaseSync(path.join(dataDir, 'app.db'));

db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

// Base tables (unchanged since v1)
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

const hasColumn = (table, col) =>
  db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
const hasTable = (name) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);

function migrateToGroups() {
  // v1 had a global places list. Park it aside so it can be imported into a group.
  const legacy = hasTable('places') && !hasColumn('places', 'group_id');
  if (legacy) {
    db.exec('ALTER TABLE places RENAME TO places_old');
    if (hasTable('wants')) db.exec('ALTER TABLE wants RENAME TO wants_old');
  }

  db.exec(`
  CREATE TABLE IF NOT EXISTS groups (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    country TEXT NOT NULL,
    start_date TEXT NOT NULL DEFAULT '',
    end_date TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    owner_id INTEGER NOT NULL REFERENCES users(id),
    join_code TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS group_members (
    group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    joined_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (group_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS group_cities (
    id INTEGER PRIMARY KEY,
    group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    position INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS places (
    id INTEGER PRIMARY KEY,
    group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    author_name TEXT NOT NULL,
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('place','restaurant')),
    city TEXT NOT NULL,
    address TEXT NOT NULL DEFAULT '',
    map_url TEXT NOT NULL DEFAULT '',
    cuisine TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    priority TEXT NOT NULL DEFAULT 'want' CHECK (priority IN ('must','want','maybe')),
    status TEXT NOT NULL DEFAULT 'want' CHECK (status IN ('want','visited')),
    rating INTEGER CHECK (rating BETWEEN 1 AND 5),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS wants (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    place_id INTEGER NOT NULL REFERENCES places(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, place_id)
  );
  CREATE INDEX IF NOT EXISTS idx_places_group ON places(group_id);
  CREATE INDEX IF NOT EXISTS idx_cities_group ON group_cities(group_id, position);
  `);

  if (legacy) {
    const old = db.prepare('SELECT * FROM places_old').all();
    if (old.length) {
      const owner = db.prepare('SELECT id FROM users ORDER BY is_admin DESC, id LIMIT 1').get();
      if (owner) {
        const code = 'IMPORTED' + Date.now().toString(36).toUpperCase().slice(-4);
        const gid = Number(db.prepare(
          "INSERT INTO groups (name,country,owner_id,join_code) VALUES ('Imported places','Various',?,?)"
        ).run(owner.id, code).lastInsertRowid);
        db.exec(`INSERT INTO group_members (group_id,user_id) SELECT ${gid}, id FROM users`);
        const cities = [...new Set(old.map((p) => p.city))];
        cities.forEach((c, i) => db.prepare('INSERT INTO group_cities (group_id,name,position) VALUES (?,?,?)').run(gid, c, i));
        for (const p of old) {
          db.prepare(`INSERT INTO places (id,group_id,user_id,author_name,name,type,city,address,map_url,cuisine,notes,priority,status,rating,created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,'want',?,?,?)`)
            .run(p.id, gid, p.user_id, p.author_name, p.name, p.type, p.city, p.address, p.map_url, p.cuisine, p.notes, p.status, p.rating, p.created_at);
        }
        if (hasTable('wants_old')) db.exec('INSERT OR IGNORE INTO wants SELECT user_id, place_id FROM wants_old');
      }
    }
    if (hasTable('wants_old')) db.exec('DROP TABLE wants_old');
    db.exec('DROP TABLE places_old');
  }
}

const version = db.prepare('PRAGMA user_version').get().user_version;
if (version < 2) {
  db.exec('BEGIN');
  try {
    migrateToGroups();
    db.exec('PRAGMA user_version = 2');
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// Group accent colour: an index 0-7 into the palette in style.css.
// Default is derived from the name so existing groups get a colour with no action.
const colorFor = (name) => [...String(name)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % 8;
db.colorFor = colorFor;

if (version < 3) {
  db.exec('BEGIN');
  try {
    if (!hasColumn('groups', 'color')) db.exec('ALTER TABLE groups ADD COLUMN color INTEGER NOT NULL DEFAULT 0');
    for (const g of db.prepare('SELECT id, name FROM groups').all()) {
      db.prepare('UPDATE groups SET color = ? WHERE id = ?').run(colorFor(g.name), g.id);
    }
    db.exec('PRAGMA user_version = 3');
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

db.transaction = (fn) => {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
};

module.exports = db;
