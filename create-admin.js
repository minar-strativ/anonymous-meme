// Creates an admin account, or makes an existing account an admin.
// Run it on the server, while the forum has been started at least once so the database exists:
//   node create-admin.js <userId> <password> [nickname]
// Admin rights can't be granted through the API, so nobody can register their way into them.
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { DatabaseSync } = require('node:sqlite');

const scrypt = promisify(crypto.scrypt);
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${(await scrypt(pw, salt, 64)).toString('hex')}`;
}

async function main() {
  const [rawId, password, nickname] = process.argv.slice(2);
  if (!rawId || !password) {
    console.error('Usage: node create-admin.js <userId> <password> [nickname]');
    process.exit(1);
  }
  const userId = rawId.trim().toLowerCase();
  if (!/^[a-z0-9_]{3,20}$/.test(userId)) throw new Error('User ID: 3-20 letters, numbers or _');
  if (password.length < 6 || password.length > 200) throw new Error('Password: 6-200 characters');

  // DB_FILE must match the server's database when it isn't the default forum.db next to this file.
  const db = new DatabaseSync(process.env.DB_FILE || path.join(__dirname, 'forum.db'));
  const existing = db.prepare('SELECT id, pw_hash FROM users WHERE user_id = ?').get(userId);
  if (existing) {
    // Promote only when the password matches the account, so the wrong account can't be promoted by mistake.
    const [salt, hash] = existing.pw_hash.split(':');
    const given = await scrypt(password, salt, 64);
    if (!crypto.timingSafeEqual(given, Buffer.from(hash, 'hex'))) {
      throw new Error(`${userId} exists and the password does not match, so it was not changed`);
    }
    db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(existing.id);
    console.log(`${userId} is now an admin`);
  } else {
    const name = String(nickname ?? userId).trim().slice(0, 30) || userId;
    const tag = crypto.randomBytes(2).toString('hex');
    db.prepare('INSERT INTO users (nickname, tag, user_id, pw_hash, created, is_admin) VALUES (?, ?, ?, ?, ?, 1)')
      .run(name, tag, userId, await hashPassword(password), Date.now());
    console.log(`created admin ${userId}`);
  }
  db.close();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
