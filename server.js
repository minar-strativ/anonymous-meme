const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');
const multer = require('multer');
const sharp = require('sharp');
const { rateLimit } = require('express-rate-limit');

const PORT = process.env.PORT || 3000;
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const EMOJIS = ['😂', '👍', '❤️', '🔥', '💀', '😢'];
const PAGE_SIZE = 10;
const IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const SHARP_EXT = { jpeg: '.jpg', png: '.png', gif: '.gif', webp: '.webp' };
const SESSION_MS = 30 * 864e5;
const LOCK_MS = 15 * 60e3;
const LOCK_AFTER = 5;
// Checked against when a user ID doesn't exist, so unknown IDs cost the same time as real ones.
const DUMMY_HASH = `${'0'.repeat(32)}:${'0'.repeat(128)}`;

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const db = new DatabaseSync(path.join(__dirname, 'forum.db'));
db.exec(`
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  nickname TEXT NOT NULL,
  tag TEXT NOT NULL DEFAULT '',
  user_id TEXT NOT NULL UNIQUE,
  pw_hash TEXT NOT NULL,
  created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS memes (
  id INTEGER PRIMARY KEY,
  uid INTEGER NOT NULL REFERENCES users(id),
  caption TEXT NOT NULL DEFAULT '',
  file TEXT NOT NULL,
  created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reactions (
  meme_id INTEGER NOT NULL REFERENCES memes(id) ON DELETE CASCADE,
  uid INTEGER NOT NULL REFERENCES users(id),
  emoji TEXT NOT NULL,
  PRIMARY KEY (meme_id, uid)
);
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY,
  meme_id INTEGER NOT NULL REFERENCES memes(id) ON DELETE CASCADE,
  uid INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  created INTEGER NOT NULL
);
`);

// Upgrade databases created by the first version. Existing sessions get expires=0, so those users log in again once.
const columns = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
if (!columns('users').includes('tag')) {
  db.exec(`ALTER TABLE users ADD COLUMN tag TEXT NOT NULL DEFAULT ''`);
  for (const u of db.prepare('SELECT id FROM users').all()) {
    db.prepare('UPDATE users SET tag = ? WHERE id = ?').run(crypto.randomBytes(2).toString('hex'), u.id);
  }
}
if (!columns('sessions').includes('expires')) {
  db.exec(`ALTER TABLE sessions ADD COLUMN expires INTEGER NOT NULL DEFAULT 0`);
}
// Nicknames saved before '#' was stripped would make "nickname#tag" ambiguous. Idempotent, so safe on every start.
db.exec(`UPDATE users SET nickname = replace(nickname, '#', '') WHERE instr(nickname, '#') > 0`);

const now = () => Date.now();
const scrypt = promisify(crypto.scrypt);
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${(await scrypt(pw, salt, 64)).toString('hex')}`;
}
async function checkPassword(pw, stored) {
  const [salt, hex] = stored.split(':');
  return crypto.timingSafeEqual(await scrypt(pw, salt, 64), Buffer.from(hex, 'hex'));
}
const cleanUserId = (v) => String(v ?? '').trim().toLowerCase();
// Strip control and invisible characters and '#' (it separates nickname from tag), normalise look-alike Unicode, cap length by characters not bytes.
const cleanNickname = (v) => Array.from(
  String(v ?? '').normalize('NFKC').replace(/[#\p{Cc}\p{Cf}]/gu, '').trim(),
).slice(0, 30).join('');

function startSession(res, uid) {
  db.prepare('DELETE FROM sessions WHERE expires <= ?').run(now());
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, uid, expires) VALUES (?, ?, ?)').run(token, uid, now() + SESSION_MS);
  res.cookie('sid', token, { httpOnly: true, sameSite: 'lax', maxAge: SESSION_MS });
}

// shortcut: lockout state is in memory, so it resets on restart and isn't shared between processes. Upgrade to a DB table if you run more than one instance.
const failures = new Map(); // userId -> { count, lockedUntil }
function isLocked(userId) {
  const f = failures.get(userId);
  if (!f?.lockedUntil) return false;
  if (f.lockedUntil > now()) return true;
  failures.delete(userId);
  return false;
}
function recordFailure(userId) {
  const f = failures.get(userId) ?? { count: 0, lockedUntil: 0 };
  f.count++;
  if (f.count >= LOCK_AFTER) f.lockedUntil = now() + LOCK_MS;
  failures.set(userId, f);
}

const authLimiter = rateLimit({
  windowMs: 15 * 60e3,
  limit: Number(process.env.AUTH_RATE_LIMIT) || 50,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many attempts, try again in 15 minutes' },
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 1, parts: 2, fieldSize: 2048, fieldNameSize: 100 },
  fileFilter: (req, file, cb) => cb(null, IMAGE_MIME.has(file.mimetype)),
});

const app = express();
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(UPLOAD_DIR));

// Who is calling? Session cookie -> user (or null for guests).
app.use((req, res, next) => {
  const m = /(?:^|;\s*)sid=([a-f0-9]{64})/.exec(req.headers.cookie || '');
  req.sid = m ? m[1] : null;
  req.user = null;
  if (req.sid) {
    req.user = db.prepare(`
      SELECT u.id, u.nickname, u.tag FROM sessions s JOIN users u ON u.id = s.uid
      WHERE s.token = ? AND s.expires > ?`).get(req.sid, now()) ?? null;
  }
  next();
});

const requireUser = (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Log in first' }));

const memeOr404 = (req, res) => {
  const id = Number(req.params.id);
  if (Number.isInteger(id) && db.prepare('SELECT 1 FROM memes WHERE id = ?').get(id)) return id;
  res.status(404).json({ error: 'Meme not found' });
  return null;
};

// ---- auth ----
app.get('/api/me', (req, res) => res.json(req.user ? { nickname: req.user.nickname, tag: req.user.tag } : null));

app.post('/api/register', authLimiter, async (req, res) => {
  const nickname = cleanNickname(req.body?.nickname);
  const userId = cleanUserId(req.body?.userId);
  const password = String(req.body?.password ?? '');
  if (!nickname) return res.status(400).json({ error: 'Nickname is required' });
  if (!/^[a-z0-9_]{3,20}$/.test(userId)) return res.status(400).json({ error: 'User ID: 3-20 letters, numbers or _' });
  if (password.length < 6 || password.length > 200) return res.status(400).json({ error: 'Password: 6-200 characters' });
  // Hash first, so the existence check and insert below run with no await between them.
  const pwHash = await hashPassword(password);
  if (db.prepare('SELECT 1 FROM users WHERE user_id = ?').get(userId)) return res.status(409).json({ error: 'User ID is taken' });
  const tag = crypto.randomBytes(2).toString('hex');
  const r = db.prepare('INSERT INTO users (nickname, tag, user_id, pw_hash, created) VALUES (?, ?, ?, ?, ?)')
    .run(nickname, tag, userId, pwHash, now());
  startSession(res, Number(r.lastInsertRowid));
  res.json({ nickname, tag });
});

app.post('/api/login', authLimiter, async (req, res) => {
  const userId = cleanUserId(req.body?.userId);
  if (isLocked(userId)) return res.status(429).json({ error: 'Too many failed attempts. Try again in 15 minutes' });
  // Count the attempt before hashing, so parallel requests can't all get past LOCK_AFTER. A success clears it below.
  recordFailure(userId);
  const row = db.prepare('SELECT id, nickname, tag, pw_hash FROM users WHERE user_id = ?').get(userId);
  const ok = await checkPassword(String(req.body?.password ?? ''), row?.pw_hash ?? DUMMY_HASH);
  if (!row || !ok) return res.status(401).json({ error: 'Wrong user ID or password' });
  failures.delete(userId);
  startSession(res, row.id);
  res.json({ nickname: row.nickname, tag: row.tag });
});

app.post('/api/logout', (req, res) => {
  if (req.sid) db.prepare('DELETE FROM sessions WHERE token = ?').run(req.sid);
  res.clearCookie('sid');
  res.json({ ok: true });
});

// ---- memes ----
const SELECT_AUTHOR = 'u.nickname, u.tag';

app.post('/api/memes', requireUser, upload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Pick an image (jpg, png, gif or webp, max 5 MB)' });
  // Re-encoding drops EXIF/GPS metadata and proves the bytes really are an image. Keeps animation for gif and webp.
  // Check the real format before decoding, so SVG and other formats sharp can read never reach the re-encode.
  let meta;
  try {
    meta = await sharp(req.file.buffer, { limitInputPixels: 40e6 }).metadata();
  } catch {
    return res.status(400).json({ error: 'That file is not a valid image' });
  }
  if (!SHARP_EXT[meta.format]) return res.status(400).json({ error: 'Unsupported image type' });
  let out;
  try {
    out = await sharp(req.file.buffer, { animated: true, limitInputPixels: 40e6 })
      .rotate()
      .timeout({ seconds: 10 })
      .toBuffer({ resolveWithObject: true });
  } catch {
    return res.status(400).json({ error: 'That file is not a valid image' });
  }
  const ext = SHARP_EXT[out.info.format];
  const filename = crypto.randomBytes(16).toString('hex') + ext;
  await fs.promises.writeFile(path.join(UPLOAD_DIR, filename), out.data);

  const caption = String(req.body?.caption ?? '').trim().slice(0, 200);
  const r = db.prepare('INSERT INTO memes (uid, caption, file, created) VALUES (?, ?, ?, ?)')
    .run(req.user.id, caption, filename, now());
  res.json({ id: Number(r.lastInsertRowid) });
});

app.get('/api/memes', (req, res) => {
  const order = req.query.sort === 'top'
    ? '(SELECT COUNT(*) FROM reactions r WHERE r.meme_id = m.id) DESC, m.id DESC'
    : 'm.id DESC';
  const total = db.prepare('SELECT COUNT(*) AS n FROM memes').get().n;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  // Out-of-range or junk page numbers are clamped rather than rejected.
  const page = Math.min(Math.max(1, Number.parseInt(req.query.page, 10) || 1), pages);
  const memes = db.prepare(`
    SELECT m.id, m.caption, m.file, m.created, ${SELECT_AUTHOR},
           (SELECT COUNT(*) FROM comments c WHERE c.meme_id = m.id) AS comment_count
    FROM memes m JOIN users u ON u.id = m.uid
    ORDER BY ${order} LIMIT ? OFFSET ?`).all(PAGE_SIZE, (page - 1) * PAGE_SIZE);

  const counts = {};
  for (const r of db.prepare('SELECT meme_id, emoji, COUNT(*) AS n FROM reactions GROUP BY meme_id, emoji').all()) {
    (counts[r.meme_id] ??= {})[r.emoji] = r.n;
  }
  const mine = {};
  if (req.user) {
    for (const r of db.prepare('SELECT meme_id, emoji FROM reactions WHERE uid = ?').all(req.user.id)) mine[r.meme_id] = r.emoji;
  }
  res.json({
    memes: memes.map((m) => ({
      ...m,
      file: `/uploads/${m.file}`,
      reactions: counts[m.id] || {},
      mine: mine[m.id] || null,
    })),
    page,
    pages,
    total,
  });
});

// toggle: same emoji again removes it, a different emoji replaces it
app.put('/api/memes/:id/react', requireUser, (req, res) => {
  const id = memeOr404(req, res);
  if (id === null) return;
  const emoji = req.body?.emoji;
  if (!EMOJIS.includes(emoji)) return res.status(400).json({ error: 'Unknown reaction' });
  const cur = db.prepare('SELECT emoji FROM reactions WHERE meme_id = ? AND uid = ?').get(id, req.user.id);
  if (cur?.emoji === emoji) {
    db.prepare('DELETE FROM reactions WHERE meme_id = ? AND uid = ?').run(id, req.user.id);
  } else {
    db.prepare('INSERT OR REPLACE INTO reactions (meme_id, uid, emoji) VALUES (?, ?, ?)').run(id, req.user.id, emoji);
  }
  res.json({ ok: true });
});

// ---- comments ----
app.get('/api/memes/:id/comments', (req, res) => {
  const id = memeOr404(req, res);
  if (id === null) return;
  res.json(db.prepare(`
    SELECT c.body, c.created, ${SELECT_AUTHOR}
    FROM comments c JOIN users u ON u.id = c.uid
    WHERE c.meme_id = ? ORDER BY c.id`).all(id));
});

app.post('/api/memes/:id/comments', requireUser, (req, res) => {
  const id = memeOr404(req, res);
  if (id === null) return;
  const body = String(req.body?.body ?? '').trim().slice(0, 500);
  if (!body) return res.status(400).json({ error: 'Comment is empty' });
  db.prepare('INSERT INTO comments (meme_id, uid, body, created) VALUES (?, ?, ?, ?)').run(id, req.user.id, body, now());
  res.json({ ok: true });
});

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Max file size is 5 MB' : err.message });
  }
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Bad JSON' });
  console.error(err);
  res.status(500).json({ error: 'Server error' });
});

app.listen(PORT, () => console.log(`Meme forum on http://localhost:${PORT}`));
