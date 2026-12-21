'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { randomBytes, scryptSync, timingSafeEqual } = require('node:crypto');
const HOME = '/index.html';
const LEGACY_PAGES = new Set(['/availableslot.html', '/dashboard.html', '/scan.html', '/history.html']);
const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT) || 3000;
const SESSION_COOKIE = 'rack_session';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const sessions = new Map();
const SQLITE_SCHEMA = fs.readFileSync(path.join(__dirname, 'schema.sqlite.sql'), 'utf8');

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.ico': 'image/x-icon', '.webp': 'image/webp', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};
const HIDDEN = /(^|\/)(\.|node_modules(\/|$)|database(\/|$)|package(-lock)?\.json$)/i;

let sqlite;
let schemaReady;
let accountsReady;
let sqliteWriteQueue = Promise.resolve();

function loadDotEnv() {
  let contents;
  try { contents = fs.readFileSync(path.join(ROOT, '.env'), 'utf8'); }
  catch { return; }
  for (const line of contents.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || process.env[match[1]] !== undefined) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, '');
    }
    process.env[match[1]] = value;
  }
}

loadDotEnv();

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function sqliteFile() {
  const configured = process.env.SQLITE_DATABASE || path.join('Database', 'rack-availability.sqlite');
  return path.isAbsolute(configured) ? configured : path.resolve(ROOT, configured);
}

function createSqliteClient(filename, closeOnRelease = false) {
  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); }
  catch { throw new HttpError(503, 'SQLite requires Node.js 22.5 or newer.'); }
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const database = new DatabaseSync(filename);
  database.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

  return {
    async query(statement) {
      database.exec(statement);
      return [[], []];
    },
    async execute(statement, values = []) {
      const prepared = database.prepare(statement);
      if (/^\s*(SELECT|WITH|PRAGMA)\b/i.test(statement)) return [prepared.all(...values), []];
      const result = prepared.run(...values);
      return [{ insertId: Number(result.lastInsertRowid || 0), affectedRows: Number(result.changes || 0) }, []];
    },
    async getConnection() {
      const previous = sqliteWriteQueue;
      let unlock;
      sqliteWriteQueue = new Promise((resolve) => { unlock = resolve; });
      await previous;
      try {
        const transaction = createSqliteClient(filename, true);
        const release = transaction.release;
        transaction.release = () => { try { release(); } finally { unlock(); } };
        return transaction;
      } catch (error) {
        unlock();
        throw error;
      }
    },
    async beginTransaction() { database.exec('BEGIN IMMEDIATE'); },
    async commit() { database.exec('COMMIT'); },
    async rollback() { database.exec('ROLLBACK'); },
    release() { if (closeOnRelease) database.close(); },
  };
}

function getDatabase() {
  if (!sqlite) sqlite = createSqliteClient(sqliteFile());
  return sqlite;
}

async function applySchema(client) {
  await client.query(SQLITE_SCHEMA);
}

async function migrateSqliteRackType(client) {
  const [placementColumns] = await client.execute('PRAGMA table_info(rack_placements)');
  if (!placementColumns.some((column) => column.name === 'rack_type')) {
    await client.query(`CREATE TABLE rack_placements_v2 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rack_type TEXT NOT NULL DEFAULT 'small' CHECK (rack_type IN ('small', 'big')),
      feeder_id TEXT NOT NULL UNIQUE CHECK (feeder_id GLOB '[A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9] [A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9]'),
      rack_no INTEGER NOT NULL CHECK (rack_no BETWEEN 1 AND 8),
      layer_no INTEGER NOT NULL CHECK (layer_no BETWEEN 1 AND 8),
      side TEXT NOT NULL CHECK (side IN ('L', 'R')),
      slot_no INTEGER NOT NULL CHECK (slot_no BETWEEN 1 AND 40),
      placed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      placed_by INTEGER,
      CHECK ((rack_type = 'small' AND layer_no <= 8 AND slot_no <= 40) OR (rack_type = 'big' AND layer_no <= 3 AND slot_no <= 20)),
      UNIQUE (rack_type, rack_no, layer_no, side, slot_no),
      FOREIGN KEY (placed_by) REFERENCES rack_users (id) ON DELETE SET NULL
    )`);
    await client.query(`INSERT INTO rack_placements_v2 (id, rack_type, feeder_id, rack_no, layer_no, side, slot_no, placed_at, placed_by)
      SELECT id, 'small', feeder_id, rack_no, layer_no, side, slot_no, placed_at, placed_by FROM rack_placements`);
    await client.query('DROP TABLE rack_placements');
    await client.query('ALTER TABLE rack_placements_v2 RENAME TO rack_placements');
  }

  const [historyColumns] = await client.execute('PRAGMA table_info(rack_history)');
  if (!historyColumns.some((column) => column.name === 'rack_type')) {
    await client.query(`CREATE TABLE rack_history_v2 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rack_type TEXT NOT NULL DEFAULT 'small' CHECK (rack_type IN ('small', 'big')),
      event_action TEXT NOT NULL CHECK (event_action IN ('placed', 'removed')),
      feeder_id TEXT NOT NULL CHECK (feeder_id GLOB '[A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9] [A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9]'),
      rack_no INTEGER NOT NULL CHECK (rack_no BETWEEN 1 AND 8),
      layer_no INTEGER NOT NULL CHECK (layer_no BETWEEN 1 AND 8),
      side TEXT NOT NULL CHECK (side IN ('L', 'R')),
      slot_no INTEGER NOT NULL CHECK (slot_no BETWEEN 1 AND 40),
      user_id INTEGER,
      occurred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      CHECK ((rack_type = 'small' AND layer_no <= 8 AND slot_no <= 40) OR (rack_type = 'big' AND layer_no <= 3 AND slot_no <= 20)),
      FOREIGN KEY (user_id) REFERENCES rack_users (id) ON DELETE SET NULL
    )`);
    await client.query(`INSERT INTO rack_history_v2 (id, rack_type, event_action, feeder_id, rack_no, layer_no, side, slot_no, user_id, occurred_at)
      SELECT id, 'small', event_action, feeder_id, rack_no, layer_no, side, slot_no, user_id, occurred_at FROM rack_history`);
    await client.query('DROP TABLE rack_history');
    await client.query('ALTER TABLE rack_history_v2 RENAME TO rack_history');
  }

  // Slot limits changed (small racks 41 slots, big racks dynamic): rebuild older tables whose CHECK constraints still cap slots.
  for (const table of ['rack_placements', 'rack_history']) {
    const [defs] = await client.execute("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", [table]);
    const oldSql = defs[0]?.sql || '';
    if (!/slot_no <= 40|slot_no <= 20|BETWEEN 1 AND 40/.test(oldSql)) continue;
    const newSql = oldSql
      .replace(/CREATE TABLE\s+"?\w+"?/i, `CREATE TABLE ${table}_slots_new`)
      .replace(/slot_no BETWEEN 1 AND 40/g, 'slot_no BETWEEN 1 AND 999')
      .replace(/slot_no <= 40/g, 'slot_no <= 41')
      .replace(/slot_no <= 20/g, 'slot_no <= 999');
    await client.query(newSql);
    await client.query(`INSERT INTO ${table}_slots_new SELECT * FROM ${table}`);
    await client.query(`DROP TABLE ${table}`);
    await client.query(`ALTER TABLE ${table}_slots_new RENAME TO ${table}`);
  }

  await client.query('CREATE INDEX IF NOT EXISTS rack_placements_rack_idx ON rack_placements (rack_type, rack_no, layer_no, side, slot_no)');
  await client.query('CREATE INDEX IF NOT EXISTS rack_history_rack_time_idx ON rack_history (rack_type, rack_no, occurred_at, id)');
  await client.query('CREATE INDEX IF NOT EXISTS rack_history_feeder_time_idx ON rack_history (feeder_id, occurred_at, id)');
}

async function migrateRackType(client) {
  await client.query('BEGIN IMMEDIATE');
  try {
    await migrateSqliteRackType(client);
    await client.query('COMMIT');
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* transaction already closed */ }
    throw error;
  }
}

async function db() {
  const client = getDatabase();
  if (!schemaReady) schemaReady = applySchema(client).then(() => migrateRackType(client)).catch((error) => { schemaReady = null; throw error; });
  await schemaReady;
  if (!accountsReady) accountsReady = seedAccounts(client).catch((error) => { accountsReady = null; throw error; });
  await accountsReady;
  return client;
}

function hashPassword(password) {
  const salt = randomBytes(16);
  const key = scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('hex')}$${key.toString('hex')}`;
}

function verifyPassword(password, encoded) {
  const [scheme, nText, rText, pText, saltHex, keyHex] = String(encoded || '').split('$');
  if (scheme !== 'scrypt' || !nText || !rText || !pText || !saltHex || !keyHex) return false;
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(keyHex, 'hex');
  const N = Number(nText), r = Number(rText), p = Number(pText);
  if (!salt.length || !expected.length || !Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  try {
    const actual = scryptSync(String(password), salt, expected.length, { N, r, p });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// Accounts live in the rack_users table of the SQLite file. Existing accounts are never touched here;
// only a missing admin or guest is created. Change passwords with:  node Database/set-password.js <user> <password>
async function seedAccounts(client) {
  const [users] = await client.execute("SELECT LOWER(username) AS username FROM rack_users WHERE LOWER(username) IN ('admin', 'guest')");
  const have = new Set(users.map((row) => row.username));
  const defaults = [
    ['admin', 'Admin', 'admin', process.env.RACK_ADMIN_PASSWORD || 'admin123'],
    ['guest', 'Guest', 'guest', process.env.RACK_GUEST_PASSWORD || 'guest123'],
  ];
  for (const [username, fullName, role, password] of defaults) {
    if (have.has(username)) continue;
    await client.execute('INSERT INTO rack_users (username, full_name, password_hash, account_role, is_active) VALUES (?, ?, ?, ?, 1)',
      [username, fullName, hashPassword(password), role]);
    console.log(`  Created the ${username} account (password: ${process.env[`RACK_${username.toUpperCase()}_PASSWORD`] ? 'from .env' : 'default, change it'}).`);
  }
}

function json(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 32 * 1024) { reject(new HttpError(413, 'Request body is too large.')); req.destroy(); }
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try { resolve(JSON.parse(body)); }
      catch { reject(new HttpError(400, 'Request body must be valid JSON.')); }
    });
    req.on('error', reject);
  });
}

function sessionCookie(req, token, maxAge) {
  const secure = req.socket?.encrypted ? '; Secure' : '';
  return `${SESSION_COOKIE}=${token}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Lax${secure}`;
}

function requestSession(req) {
  const cookie = String(req.headers.cookie || '').split(';').map((part) => part.trim());
  const token = cookie.find((part) => part.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
  if (!token) return null;
  const session = sessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    sessions.delete(token);
    return null;
  }
  return session;
}

async function userById(client, id) {
  const [rows] = await client.execute(
    `SELECT id, username, full_name AS fullName, account_role AS role
       FROM rack_users WHERE id = ? AND is_active = 1`, [id]);
  return rows[0] || null;
}

function normalizedFeeder(value) { return String(value || '').trim().toUpperCase(); }
function validFeeder(value) { return /^[A-Z0-9]{5} [A-Z0-9]{6}$/.test(value); }
function asPlacement(row) {
  return {
    id: Number(row.id), feederId: row.feeder_id, rackType: row.rack_type || 'small', rack: row.rack_no, layer: row.layer_no,
    side: row.side, slot: row.slot_no, placedAt: row.placed_at, by: row.placed_by_name || '',
  };
}
function asHistory(row) {
  return {
    id: Number(row.id), type: row.action, serial: row.feeder_id, rackType: row.rack_type || 'small', rack: row.rack_no,
    layer: row.layer_no, side: row.side, slot: row.slot_no, at: row.occurred_at,
    by: row.user_name || '',
  };
}

async function api(req, res, url) {
  const route = url.pathname;
  if (route === '/api/health' && req.method === 'GET') {
    await db();
    return json(res, 200, { ok: true, database: 'connected', engine: 'sqlite' });
  }

  if (route === '/api/auth/login' && req.method === 'POST') {
    const body = await readBody(req);
    const username = String(body.username || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!username || !password || password.length > 256) throw new HttpError(401, 'Invalid username or password.');

    const client = await db();
    const [rows] = await client.execute(
      `SELECT id, username, full_name AS fullName, account_role AS role, password_hash
         FROM rack_users WHERE LOWER(username) = ? AND is_active = 1`, [username]);
    const account = rows[0];
    if (!account || !verifyPassword(password, account.password_hash)) {
      throw new HttpError(401, 'Invalid username or password.');
    }

    const sessionUser = {
      id: account.id,
      username: account.username,
      displayName: account.fullName,
      role: String(account.role).toLowerCase() === 'admin' ? 'Admin' : 'Guest',
      area: 'Rack Availability',
    };
    const token = randomBytes(32).toString('base64url');
    sessions.set(token, { user: sessionUser, expiresAt: Date.now() + SESSION_TTL_MS });
    return json(res, 200, { user: sessionUser }, { 'Set-Cookie': sessionCookie(req, token, SESSION_TTL_MS / 1000) });
  }

 if (route === '/api/auth/session' && req.method === 'GET') {
  const session = requestSession(req);
  return json(res, 200, { user: session ? session.user : null });
}

  if (route === '/api/auth/logout' && req.method === 'POST') {
    const cookie = String(req.headers.cookie || '').split(';').map((part) => part.trim());
    const token = cookie.find((part) => part.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
    if (token) sessions.delete(token);
    return json(res, 200, { loggedOut: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
  }

  const session = requestSession(req);
  if (!session) throw new HttpError(401, 'Sign in to continue.');
  const client = await db();
  const user = await userById(client, session.user.id);
  if (!user) throw new HttpError(401, 'Sign in to continue.');

  if (route === '/api/placements' && req.method === 'GET') {
    const [rows] = await client.execute(
      `SELECT p.id, p.feeder_id, p.rack_type, p.rack_no, p.layer_no, p.side, p.slot_no, p.placed_at,
              u.full_name AS placed_by_name
         FROM rack_placements p LEFT JOIN rack_users u ON u.id = p.placed_by
        ORDER BY p.rack_type, p.rack_no, p.layer_no, p.side, p.slot_no`);
    return json(res, 200, { placements: rows.map(asPlacement) });
  }

  if (route === '/api/placements/lookup' && req.method === 'GET') {
    const raw = String(url.searchParams.get('q') || '').trim().toUpperCase();
    const compact = raw.replace(/[^A-Z0-9]/g, '');
    const feederId = compact.length === 11 ? `${compact.slice(0, 5)} ${compact.slice(5)}` : normalizedFeeder(raw);
    if (!validFeeder(feederId)) throw new HttpError(404, 'No placement found.');
    const [rows] = await client.execute(
      `SELECT feeder_id, rack_type, rack_no, layer_no, side, slot_no
         FROM rack_placements WHERE feeder_id = ?`, [feederId]);
    if (!rows.length) throw new HttpError(404, 'No placement found.');
    const placement = rows[0];
    return json(res, 200, {
      name: placement.feeder_id,
      rack: Number(placement.rack_no),
      type: placement.rack_type,
      layer: Number(placement.layer_no),
      side: placement.side,
      slot: Number(placement.slot_no),
    });
  }

  if (route === '/api/placements' && req.method === 'POST') {
    const body = await readBody(req);
    const feederId = normalizedFeeder(body.feederId);
    const rackType = String(body.rackType || 'small').trim().toLowerCase();
    const rack = Number(body.rack);
    const layer = Number(body.layer);
    const side = String(body.side || '').toUpperCase();
    const slot = Number(body.slot);
    const maxLayer = rackType === 'big' ? 3 : 5;
    const maxSlot = rackType === 'big' ? 999 : 41;
    if (!validFeeder(feederId)) throw new HttpError(400, 'Use 5 letters or numbers, a space, then 6 letters or numbers.');
    if (!['small', 'big'].includes(rackType) || !Number.isInteger(rack) || rack < 1 || rack > (rackType === 'big' ? 4 : 8) || !Number.isInteger(layer) || layer < 1 || layer > maxLayer || !['L', 'R'].includes(side) || !Number.isInteger(slot) || slot < 1 || slot > maxSlot) {
      throw new HttpError(400, 'Choose an available rack slot.');
    }
    const tx = await client.getConnection();
    try {
      await tx.beginTransaction();
      const [result] = await tx.execute(
        `INSERT INTO rack_placements (feeder_id, rack_type, rack_no, layer_no, side, slot_no, placed_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`, [feederId, rackType, rack, layer, side, slot, user.id]);
      await tx.execute(
        `INSERT INTO rack_history (event_action, feeder_id, rack_type, rack_no, layer_no, side, slot_no, user_id)
         VALUES ('placed', ?, ?, ?, ?, ?, ?, ?)`, [feederId, rackType, rack, layer, side, slot, user.id]);
      await tx.commit();
      return json(res, 201, { placement: asPlacement({
        id: result.insertId, feeder_id: feederId, rack_type: rackType, rack_no: rack, layer_no: layer,
        side, slot_no: slot, placed_at: new Date(), placed_by_name: user.fullName,
      }) });
    } catch (error) {
      try { await tx.rollback(); } catch { /* transaction already closed */ }
      const isDuplicate = /UNIQUE constraint failed/i.test(error.message || '');
      if (isDuplicate) {
        const duplicateFeeder = /rack_placements_feeder_id_uq|rack_placements\.feeder_id/i.test(error.message || '');
        throw new HttpError(409, duplicateFeeder ? 'This Feeder Id is already placed.' : 'That slot has just been taken. Refresh and choose another slot.');
      }
      throw error;
    } finally {
      tx.release();
    }
  }

  const placementMatch = /^\/api\/placements\/(\d+)$/.exec(route);
  if (placementMatch && req.method === 'DELETE') {
    const id = Number(placementMatch[1]);
    const tx = await client.getConnection();
    try {
      await tx.beginTransaction();
      const lock = '';
      const [rows] = await tx.execute(`SELECT id, feeder_id, rack_type, rack_no, layer_no, side, slot_no FROM rack_placements WHERE id = ?${lock}`, [id]);
      if (!rows.length) throw new HttpError(404, 'That slot is already empty.');
      const placement = rows[0];
      await tx.execute('DELETE FROM rack_placements WHERE id = ?', [id]);
      await tx.execute(
        `INSERT INTO rack_history (event_action, feeder_id, rack_type, rack_no, layer_no, side, slot_no, user_id)
         VALUES ('removed', ?, ?, ?, ?, ?, ?, ?)`,
        [placement.feeder_id, placement.rack_type, placement.rack_no, placement.layer_no, placement.side, placement.slot_no, user.id]);
      await tx.commit();
      return json(res, 200, { removed: asPlacement(placement) });
    } catch (error) {
      try { await tx.rollback(); } catch { /* transaction already closed */ }
      throw error;
    } finally {
      tx.release();
    }
  }

  if (route === '/api/history' && req.method === 'GET') {
    const requested = Number(url.searchParams.get('limit')) || 200;
    const limit = Math.max(1, Math.min(requested, 5000));
    const [rows] = await client.execute(
      `SELECT h.id, h.event_action AS action, h.feeder_id, h.rack_type, h.rack_no, h.layer_no, h.side, h.slot_no,
              h.occurred_at, u.full_name AS user_name
         FROM rack_history h LEFT JOIN rack_users u ON u.id = h.user_id
        ORDER BY h.occurred_at DESC, h.id DESC LIMIT ?`, [limit]);
    return json(res, 200, { events: rows.map(asHistory) });
  }

  throw new HttpError(404, 'API route not found.');
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); }
  catch { return send(res, 400, 'Bad request'); }

  if (url.pathname.startsWith('/api/')) {
    try { return await api(req, res, url); }
    catch (error) {
      const status = error instanceof HttpError ? error.status : (/UNIQUE constraint failed/i.test(error.message || '') ? 409 : 500);
      if (status >= 500) console.error('API error:', error.message);
      const message = error instanceof HttpError ? error.message : (status >= 500 ? 'The server could not complete the request.' : error.message);
      return json(res, status, { error: message });
    }
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); }
  catch { return send(res, 400, 'Bad request'); }
  if (pathname === '/favicon.ico') pathname = '/Img/RTdbX.ico';
  if (pathname === '/') pathname = HOME;
  // The old separate pages now live inside index.html. Printed slot QR labels and bookmarks still point at them.
  if (LEGACY_PAGES.has(pathname.toLowerCase())) pathname = HOME;
  if (HIDDEN.test(pathname)) return send(res, 404, 'Not found');

  const file = path.resolve(ROOT, `.${pathname}`);
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) return send(res, 403, 'Forbidden');
  fs.stat(file, (error, stat) => {
    if (error || !stat.isFile()) return send(res, 404, `Not found: ${pathname}`);
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': stat.size, 'Cache-Control': 'no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') console.error(`Port ${PORT} is already in use. Set PORT to another port and restart.`);
  else console.error(error);
  process.exit(1);
});

server.listen(PORT, () => {
  console.log(`\n  Rack Availability server\n  -> http://localhost:${PORT}/\n`);
  console.log(`  Database: ${sqliteFile()}`);
});