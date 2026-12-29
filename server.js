const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');
const multer = require('multer');

const PORT = process.env.PORT || 3000;
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const EMOJIS = ['😂', '👍', '❤️', '🔥', '💀'];
const IMAGE_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' };

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const db = new DatabaseSync(path.join(__dirname, 'forum.db'));
db.exec(`
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  nickname TEXT NOT NULL,
  user_id TEXT NOT NULL UNIQUE,
  pw_hash TEXT NOT NULL,
  created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE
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

const now = () => Date.now();
// shortcut: scrypt with a per-user salt is enough for an internal tool, upgrade to argon2 if exposed publicly
const hashPassword = (pw) => {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
};
const checkPassword = (pw, stored) => {
  const [salt, hex] = stored.split(':');
  return crypto.timingSafeEqual(crypto.scryptSync(pw, salt, 64), Buffer.from(hex, 'hex'));
};
const cleanUserId = (v) => String(v ?? '').trim().toLowerCase();

function startSession(res, uid) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, uid) VALUES (?, ?)').run(token, uid);
  res.cookie('sid', token, { httpOnly: true, sameSite: 'lax', maxAge: 30 * 864e5 });
}

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex') + IMAGE_TYPES[file.mimetype]),
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, Boolean(IMAGE_TYPES[file.mimetype])),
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
    req.user = db.prepare('SELECT u.id, u.nickname FROM sessions s JOIN users u ON u.id = s.uid WHERE s.token = ?').get(req.sid) ?? null;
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
app.get('/api/me', (req, res) => res.json(req.user ? { nickname: req.user.nickname } : null));

app.post('/api/register', (req, res) => {
  const nickname = String(req.body?.nickname ?? '').trim().slice(0, 30);
  const userId = cleanUserId(req.body?.userId);
  const password = String(req.body?.password ?? '');
  if (!nickname) return res.status(400).json({ error: 'Nickname is required' });
  if (!/^[a-z0-9_]{3,20}$/.test(userId)) return res.status(400).json({ error: 'User ID: 3-20 letters, numbers or _' });
  if (password.length < 6 || password.length > 200) return res.status(400).json({ error: 'Password: 6-200 characters' });
  if (db.prepare('SELECT 1 FROM users WHERE user_id = ?').get(userId)) return res.status(409).json({ error: 'User ID is taken' });
  const r = db.prepare('INSERT INTO users (nickname, user_id, pw_hash, created) VALUES (?, ?, ?, ?)')
    .run(nickname, userId, hashPassword(password), now());
  startSession(res, Number(r.lastInsertRowid));
  res.json({ nickname });
});

app.post('/api/login', (req, res) => {
  const row = db.prepare('SELECT id, nickname, pw_hash FROM users WHERE user_id = ?').get(cleanUserId(req.body?.userId));
  if (!row || !checkPassword(String(req.body?.password ?? ''), row.pw_hash)) {
    return res.status(401).json({ error: 'Wrong user ID or password' });
  }
  startSession(res, row.id);
  res.json({ nickname: row.nickname });
});

app.post('/api/logout', (req, res) => {
  if (req.sid) db.prepare('DELETE FROM sessions WHERE token = ?').run(req.sid);
  res.clearCookie('sid');
  res.json({ ok: true });
});

// ---- memes ----
app.post('/api/memes', requireUser, upload.single('image'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Pick an image (jpg, png, gif or webp, max 5 MB)' });
  const caption = String(req.body?.caption ?? '').trim().slice(0, 200);
  const r = db.prepare('INSERT INTO memes (uid, caption, file, created) VALUES (?, ?, ?, ?)')
    .run(req.user.id, caption, req.file.filename, now());
  res.json({ id: Number(r.lastInsertRowid) });
});

app.get('/api/memes', (req, res) => {
  const order = req.query.sort === 'top'
    ? '(SELECT COUNT(*) FROM reactions r WHERE r.meme_id = m.id) DESC, m.id DESC'
    : 'm.id DESC';
  const memes = db.prepare(`
    SELECT m.id, m.caption, m.file, m.created, u.nickname,
           (SELECT COUNT(*) FROM comments c WHERE c.meme_id = m.id) AS comment_count
    FROM memes m JOIN users u ON u.id = m.uid
    ORDER BY ${order} LIMIT 50`).all();

  const counts = {};
  for (const r of db.prepare('SELECT meme_id, emoji, COUNT(*) AS n FROM reactions GROUP BY meme_id, emoji').all()) {
    (counts[r.meme_id] ??= {})[r.emoji] = r.n;
  }
  const mine = {};
  if (req.user) {
    for (const r of db.prepare('SELECT meme_id, emoji FROM reactions WHERE uid = ?').all(req.user.id)) mine[r.meme_id] = r.emoji;
  }
  res.json(memes.map((m) => ({
    ...m,
    file: `/uploads/${m.file}`,
    reactions: counts[m.id] || {},
    mine: mine[m.id] || null,
  })));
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
    SELECT c.body, c.created, u.nickname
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
