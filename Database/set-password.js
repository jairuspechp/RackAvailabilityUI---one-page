// Usage:  node Database/set-password.js <username> <new-password>
// Changes a password directly in the SQLite file. The running server picks it up on the next sign-in, no restart needed.
'use strict';
const path = require('path');
const { randomBytes, scryptSync } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const [username, password] = process.argv.slice(2);
if (!username || !password) { console.error('Usage: node Database/set-password.js <username> <new-password>'); process.exit(1); }

const file = process.env.SQLITE_DATABASE
  ? path.resolve(process.cwd(), process.env.SQLITE_DATABASE)
  : path.join(__dirname, 'rack-availability.sqlite');
const salt = randomBytes(16);
const key = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
const hash = `scrypt$16384$8$1$${salt.toString('hex')}$${key.toString('hex')}`;

const db = new DatabaseSync(file);
db.exec('PRAGMA busy_timeout = 5000');
const result = db.prepare('UPDATE rack_users SET password_hash = ?, is_active = 1 WHERE LOWER(username) = LOWER(?)').run(hash, username);
console.log(result.changes ? `Password for "${username}" updated in ${file}` : `No account named "${username}" in ${file}`);
db.close();
