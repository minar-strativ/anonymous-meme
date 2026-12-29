const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');
const multer = require('multer');
const sharp = require('sharp');
const media = require('./media');
const { rateLimit } = require('express-rate-limit');

const PORT = process.env.PORT || 3000;
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const AVATAR_DIR = path.join(UPLOAD_DIR, 'avatars');
const EMOJIS = ['😂', '💀', '🤡', '🗿', '🫠', '😭'];
// Every emoji a reaction may use, from the picker's data file. Missing or malformed: only the defaults work.
let EMOJI_DATA = [];
const ALL_EMOJIS = new Set(EMOJIS);
try {
  EMOJI_DATA = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'emoji-data.json'), 'utf8')).categories;
  for (const c of EMOJI_DATA) for (const e of c.emojis) ALL_EMOJIS.add(e.e);
} catch (err) {
  EMOJI_DATA = [];
  console.warn(`emoji-data.json not usable (${err.message}); only the default reactions are allowed`);
}
const PAGE_SIZE = 10;
const COMMENT_PAGE = 20;
const IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const SHARP_EXT = { jpeg: '.jpg', png: '.png', gif: '.gif', webp: '.webp' };
// Posts can also be short videos: re-encoded to MP4 by ffmpeg (see media.js). Off if ffmpeg is missing.
const VIDEO_MIME = new Set(['video/mp4', 'video/webm']);
const MAX_VIDEO = 25 * 1024 * 1024;
const MAX_IMAGE = 5 * 1024 * 1024;
const MAX_VIDEOS_PER_HOUR = 10;
const VIDEO_OK = media.videoAvailable();
const SESSION_MS = 30 * 864e5;
const LOCK_MS = 15 * 60e3;
const LOCK_AFTER = 5;
// Checked against when a user ID doesn't exist, so unknown IDs cost the same time as real ones.
const DUMMY_HASH = `${'0'.repeat(32)}:${'0'.repeat(128)}`;

fs.mkdirSync(AVATAR_DIR, { recursive: true });
const db = new DatabaseSync(process.env.DB_FILE || path.join(__dirname, 'forum.db'));
db.exec(`
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  nickname TEXT NOT NULL,
  tag TEXT NOT NULL DEFAULT '',
  user_id TEXT NOT NULL UNIQUE,
  pw_hash TEXT NOT NULL,
  created INTEGER NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  avatar TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS login_failures (
  user_id TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  last INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS custom_emojis (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  file TEXT NOT NULL,
  uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS notification_seen (
  uid INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  seen INTEGER NOT NULL DEFAULT 0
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
  created INTEGER NOT NULL,
  parent_id INTEGER REFERENCES comments(id) ON DELETE CASCADE,
  image TEXT
);
CREATE TABLE IF NOT EXISTS comment_reactions (
  comment_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  uid INTEGER NOT NULL REFERENCES users(id),
  emoji TEXT NOT NULL,
  PRIMARY KEY (comment_id, uid)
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
if (!columns('comments').includes('parent_id')) {
  db.exec(`ALTER TABLE comments ADD COLUMN parent_id INTEGER REFERENCES comments(id) ON DELETE CASCADE`);
}
if (!columns('comments').includes('image')) {
  db.exec(`ALTER TABLE comments ADD COLUMN image TEXT`);
}
if (!columns('login_failures').includes('last')) {
  db.exec(`ALTER TABLE login_failures ADD COLUMN last INTEGER NOT NULL DEFAULT 0`);
}
if (!columns('users').includes('is_admin')) {
  db.exec(`ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0`);
}
if (!columns('users').includes('avatar')) {
  db.exec(`ALTER TABLE users ADD COLUMN avatar TEXT NOT NULL DEFAULT ''`);
}
// Indexes go after the migrations: parent_id may only exist once they have run.
db.exec(`
CREATE INDEX IF NOT EXISTS idx_comments_meme ON comments(meme_id);
CREATE INDEX IF NOT EXISTS idx_comments_parent ON comments(parent_id);
`);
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
  (typeof v === 'string' ? v : '').normalize('NFKC').replace(/[#\p{Cc}\p{Cf}]/gu, '').trim(),
).slice(0, 30).join('');

function startSession(res, uid) {
  db.prepare('DELETE FROM sessions WHERE expires <= ?').run(now());
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, uid, expires) VALUES (?, ?, ?)').run(token, uid, now() + SESSION_MS);
  res.cookie('sid', token, { httpOnly: true, sameSite: 'lax', maxAge: SESSION_MS });
}

// Lockout lives in the database, so it survives restarts and is shared by every process.
function isLocked(userId) {
  const row = db.prepare('SELECT locked_until FROM login_failures WHERE user_id = ?').get(userId);
  if (!row?.locked_until) return false;
  if (row.locked_until > now()) return true;
  db.prepare('DELETE FROM login_failures WHERE user_id = ?').run(userId); // lock expired: start counting again
  return false;
}
// One statement, so parallel attempts can't both slip under the limit.
// Failures count only within the last LOCK_MS: an old failure doesn't add to a new one. Rows that are
// neither recent nor locked are purged, so the table holds only current activity.
function recordFailure(userId) {
  const t = now();
  const windowStart = t - LOCK_MS;
  db.prepare(`INSERT INTO login_failures (user_id, count, locked_until, last) VALUES (?, 1, 0, ?)
              ON CONFLICT(user_id) DO UPDATE SET
                count = CASE WHEN last < ? THEN 1 ELSE count + 1 END,
                locked_until = CASE WHEN (CASE WHEN last < ? THEN 1 ELSE count + 1 END) >= ? THEN ? ELSE locked_until END,
                last = ?`)
    .run(userId, t, windowStart, windowStart, LOCK_AFTER, t + LOCK_MS, t);
  db.prepare('DELETE FROM login_failures WHERE last < ? AND locked_until < ?').run(t - LOCK_MS, t);
}

const authLimiter = rateLimit({
  windowMs: 15 * 60e3,
  limit: Number(process.env.AUTH_RATE_LIMIT) || 50,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many attempts, try again in 15 minutes' },
});

// fields = how many non-file form fields the route accepts (a comment sends body and parentId)
const imageUpload = (fields) => multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1, fields, parts: fields + 1, fieldSize: 2048, fieldNameSize: 100 },
  fileFilter: (req, file, cb) => cb(null, IMAGE_MIME.has(file.mimetype)),
});
// Posts take an image, a short video, or a GIF URL, plus a caption. Videos are held in memory (25 MB) and checked before anything is saved.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_VIDEO, files: 1, fields: 2, parts: 3, fieldSize: 2048, fieldNameSize: 100 },
  fileFilter: (req, file, cb) => cb(null, IMAGE_MIME.has(file.mimetype) || VIDEO_MIME.has(file.mimetype)),
});
// "At most `max` of this in the last `windowMs`, per key". Videos cost a transcode each.
const recentUse = new Map();
function allow(key, max, windowMs) {
  const t = Date.now();
  const recent = (recentUse.get(key) ?? []).filter((x) => t - x < windowMs);
  const ok = recent.length < max;
  if (ok) recent.push(t);
  if (recent.length) recentUse.set(key, recent); else recentUse.delete(key);
  return ok;
}
const allowVideo = (uid) => allow(`video-${uid}`, MAX_VIDEOS_PER_HOUR, 36e5);
// Checks the video is real and short, then re-encodes it (which strips metadata). Returns { file } or { error }.
async function saveVideo(buffer) {
  const tmp = path.join(os.tmpdir(), `pk-${crypto.randomBytes(12).toString('hex')}`);
  await fs.promises.writeFile(tmp, buffer);
  try {
    const probe = await media.probeVideo(tmp);
    if (!probe.ok) return { error: probe.error };
    const file = crypto.randomBytes(16).toString('hex') + '.mp4';
    const out = path.join(UPLOAD_DIR, file);
    if (!(await media.inLine(() => media.transcodeVideo(tmp, out, probe.format)))) {
      await removeUploads([file]);
      return { error: 'Could not process that video' };
    }
    return { file };
  } finally {
    fs.promises.unlink(tmp).catch(() => {});
  }
}
const commentUpload = imageUpload(3); // body, parentId and gifUrl

const app = express();
// One proxy (Caddy) sits in front of the app, so the real client IP is the one it adds to X-Forwarded-For.
// Without this, the login rate limit would count every visitor as the proxy's address.
app.set('trust proxy', 1);
app.use(express.json({ limit: '10kb' }));
app.use((req, res, next) => { res.set('X-Content-Type-Options', 'nosniff'); next(); });
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads/avatars', express.static(AVATAR_DIR));
app.use('/uploads', express.static(UPLOAD_DIR));

// Who is calling? Session cookie -> user (or null for guests).
app.use((req, res, next) => {
  const m = /(?:^|;\s*)sid=([a-f0-9]{64})/.exec(req.headers.cookie || '');
  req.sid = m ? m[1] : null;
  req.user = null;
  if (req.sid) {
    req.user = db.prepare(`
      SELECT u.id, u.user_id, u.nickname, u.tag, u.is_admin, u.avatar FROM sessions s JOIN users u ON u.id = s.uid
      WHERE s.token = ? AND s.expires > ?`).get(req.sid, now()) ?? null;
  }
  next();
});

const requireUser = (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Log in first' }));

// ---- live updates: a successful change to posts or comments tells open pages (Server-Sent Events) ----
// Each listener is told only "self" (your own change) or "other". No user identity is sent.
const MAX_STREAMS = 500;
const MAX_BACKLOG = 64 * 1024; // a listener further behind than this isn't reading, so it's dropped
const listeners = new Set(); // { res, uid }
function announce(actorUid) {
  for (const l of listeners) {
    if (l.res.writableLength > MAX_BACKLOG) { l.res.destroy(); listeners.delete(l); continue; }
    l.res.write(`event: changed\ndata: ${l.uid !== null && l.uid === actorUid ? 'self' : 'other'}\n\n`);
  }
}
app.use((req, res, next) => {
  // Only posts and comments (create, react, delete) count as changes people should see.
  if (req.method !== 'GET' && /^\/api\/(memes|comments)/.test(req.path)) {
    res.on('finish', () => { if (res.statusCode < 400) announce(req.user?.id ?? null); });
  }
  next();
});
const MAX_PER_IP = 10; // one client can't use up the whole stream cap
const STREAM_MS = 30 * 60e3; // streams end after this, so slots are recycled; EventSource reconnects by itself
const streamsByIp = new Map();
app.get('/api/events', (req, res) => {
  const ip = req.ip;
  if (listeners.size >= MAX_STREAMS) return res.status(503).json({ error: 'Too many live connections' });
  if ((streamsByIp.get(ip) ?? 0) >= MAX_PER_IP) return res.status(429).json({ error: 'Too many live connections from this address' });
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  const listener = { res, uid: req.user?.id ?? null };
  listeners.add(listener);
  streamsByIp.set(ip, (streamsByIp.get(ip) ?? 0) + 1);
  const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 25000); // stops idle proxies from closing the stream
  const maxAge = setTimeout(() => res.end(), STREAM_MS);
  // res, not req: the response is what stays open. Only a real disconnect frees the slot.
  res.on('close', () => {
    clearInterval(keepAlive);
    clearTimeout(maxAge);
    listeners.delete(listener);
    const left = (streamsByIp.get(ip) ?? 1) - 1;
    if (left > 0) streamsByIp.set(ip, left);
    else streamsByIp.delete(ip);
  });
});

// Admins are created or promoted with create-admin.js on the server. The API can't grant admin, so nobody can register their way in.
const canDelete = (user, authorUid) => Boolean(user && (user.id === authorUid || user.is_admin === 1));
// Files come from our own random names in the database, never from request input.
const removeUploads = (files) => Promise.all(files.filter(Boolean).map((f) =>
  fs.promises.unlink(path.join(UPLOAD_DIR, f)).catch(() => {})));

const memeOr404 = (req, res) => {
  const id = Number(req.params.id);
  if (Number.isInteger(id) && db.prepare('SELECT 1 FROM memes WHERE id = ?').get(id)) return id;
  res.status(404).json({ error: 'Meme not found' });
  return null;
};

// ---- auth ----
const avatarUrl = (file) => (file ? `/uploads/avatars/${file}` : null);
const withAvatar = ({ avatar, ...row }) => ({ ...row, avatar: avatarUrl(avatar) });
app.get('/api/me', (req, res) => res.json(req.user ? {
  id: req.user.id, nickname: req.user.nickname, tag: req.user.tag,
  avatar: avatarUrl(req.user.avatar), is_admin: req.user.is_admin === 1,
} : null));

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
  // Malformed IDs can't exist, so they're refused without being recorded. That keeps random IDs from filling the lockout table.
  if (!/^[a-z0-9_]{3,20}$/.test(userId)) return res.status(401).json({ error: 'Wrong user ID or password' });
  if (isLocked(userId)) return res.status(429).json({ error: 'Too many failed attempts. Try again in 15 minutes' });
  // Count the attempt before hashing, so parallel requests can't all get past LOCK_AFTER. A success clears it below.
  recordFailure(userId);
  const row = db.prepare('SELECT id, nickname, tag, pw_hash FROM users WHERE user_id = ?').get(userId);
  const ok = await checkPassword(String(req.body?.password ?? ''), row?.pw_hash ?? DUMMY_HASH);
  if (!row || !ok) return res.status(401).json({ error: 'Wrong user ID or password' });
  db.prepare('DELETE FROM login_failures WHERE user_id = ?').run(userId);
  startSession(res, row.id);
  res.json({ nickname: row.nickname, tag: row.tag });
});

app.post('/api/logout', (req, res) => {
  if (req.sid) db.prepare('DELETE FROM sessions WHERE token = ?').run(req.sid);
  res.clearCookie('sid');
  res.json({ ok: true });
});

// Checks the real format before decoding (so SVG and other formats never reach the re-encode), strips metadata by re-encoding, and writes the file. Returns its name, or null if the bytes aren't a supported image.
async function saveImage(buffer) {
  let meta;
  try {
    meta = await sharp(buffer, { limitInputPixels: 40e6 }).metadata();
  } catch {
    return null;
  }
  if (!SHARP_EXT[meta.format]) return null;
  let out;
  try {
    out = await sharp(buffer, { animated: true, limitInputPixels: 40e6 })
      .rotate()
      .timeout({ seconds: 10 })
      .toBuffer({ resolveWithObject: true });
  } catch {
    return null;
  }
  const ext = SHARP_EXT[out.info.format];
  if (!ext) return null;
  const filename = crypto.randomBytes(16).toString('hex') + ext;
  await fs.promises.writeFile(path.join(UPLOAD_DIR, filename), out.data);
  return filename;
}

// ---- GIFs: Giphy search, proxied so the key stays on the server (GIPHY_API_KEY in .env) ----
const GIPHY_KEY = process.env.GIPHY_API_KEY || '';
const GIPHY_HOST = /^media\d*\.giphy\.com$/;
const MAX_GIF = 5 * 1024 * 1024;

app.get('/api/gifs', requireUser, async (req, res) => {
  if (!GIPHY_KEY) return res.status(503).json({ error: 'GIF search is not set up on this server' });
  const q = String(req.query.q ?? '').trim().slice(0, 60);
  if (!q) return res.json({ gifs: [] });
  const url = new URL('https://api.giphy.com/v1/gifs/search');
  url.search = new URLSearchParams({ api_key: GIPHY_KEY, q, limit: '24', rating: 'pg-13' });
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return res.status(502).json({ error: 'GIF search failed. Try again in a moment.' });
    const body = await r.json();
    res.json({
      gifs: body.data.map((g) => ({
        id: g.id,
        title: g.title,
        preview: g.images.fixed_width_small.url,
        url: g.images.downsized.url,
      })),
    });
  } catch {
    res.status(502).json({ error: 'GIF search failed. Try again in a moment.' });
  }
});

// Downloads a GIF picked from search. Only Giphy's media host is allowed, and the bytes must really be a GIF.
async function saveRemoteGif(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' || !GIPHY_HOST.test(u.hostname)) return null;
  let buf;
  try {
    const r = await fetch(u, { signal: AbortSignal.timeout(10000), redirect: 'error' });
    if (!r.ok) return null;
    const len = Number(r.headers.get('content-length') || 0);
    if (len > MAX_GIF) return null;
    buf = Buffer.from(await r.arrayBuffer());
  } catch {
    return null;
  }
  if (buf.length > MAX_GIF || buf.subarray(0, 4).toString('latin1') !== 'GIF8') return null;
  const filename = crypto.randomBytes(16).toString('hex') + '.gif';
  await fs.promises.writeFile(path.join(UPLOAD_DIR, filename), buf);
  return filename;
}

// ---- memes ----
const SELECT_AUTHOR = 'u.nickname, u.tag, u.avatar, u.id AS author_id';

app.post('/api/memes', requireUser, upload.single('image'), async (req, res) => {
  // A post needs a title, an image, or both. An image-only post stores an empty caption.
  const caption = String(req.body?.caption ?? '').trim().slice(0, 200);
  let filename = '';
  if (req.file && VIDEO_MIME.has(req.file.mimetype)) {
    if (!VIDEO_OK) return res.status(503).json({ error: "Video isn't available on this server" });
    if (!allowVideo(req.user.id)) return res.status(429).json({ error: `You can post ${MAX_VIDEOS_PER_HOUR} videos an hour, try again later` });
    const made = await saveVideo(req.file.buffer);
    if (!made.file) return res.status(400).json({ error: made.error });
    filename = made.file;
  } else if (req.file) {
    if (req.file.size > MAX_IMAGE) return res.status(400).json({ error: 'Images can be up to 5 MB' });
    filename = await saveImage(req.file.buffer);
    if (!filename) return res.status(400).json({ error: 'That file is not a valid image' });
  } else if (req.body?.gifUrl) {
    filename = await saveRemoteGif(String(req.body.gifUrl));
    if (!filename) return res.status(400).json({ error: 'That GIF could not be added. Pick another one.' });
  }
  if (!caption && !filename) return res.status(400).json({ error: 'Write a title or attach an image or video' });
  const r = db.prepare('INSERT INTO memes (uid, caption, file, created) VALUES (?, ?, ?, ?)')
    .run(req.user.id, caption, filename, now());
  res.json({ id: Number(r.lastInsertRowid) });
});

app.get('/api/memes', (req, res) => {
  const order = req.query.sort === 'top'
    ? '(SELECT COUNT(*) FROM reactions r WHERE r.meme_id = m.id) DESC, m.id DESC'
    : 'm.id DESC';
  // q: case-insensitive text in the caption or the author's nickname. by=nickname#tag: one author's posts.
  // instr() rather than LIKE, so % and _ in the search text are plain characters.
  const q = String(req.query.q ?? '').trim().slice(0, 100).toLowerCase();
  const [byNick, byTag] = String(req.query.by ?? '').split('#');
  const clauses = [];
  const args = [];
  if (q) {
    clauses.push('(instr(lower(m.caption), ?) > 0 OR instr(lower(u.nickname), ?) > 0)');
    args.push(q, q);
  }
  if (byNick && byTag) {
    clauses.push('u.nickname = ? AND u.tag = ?');
    args.push(byNick, byTag.toLowerCase());
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM memes m JOIN users u ON u.id = m.uid ${where}`).get(...args).n;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  // Out-of-range or junk page numbers are clamped rather than rejected.
  const page = Math.min(Math.max(1, Number.parseInt(req.query.page, 10) || 1), pages);
  const memes = db.prepare(`
    SELECT m.id, m.uid, m.caption, m.file, m.created, ${SELECT_AUTHOR},
           (SELECT COUNT(*) FROM comments c WHERE c.meme_id = m.id) AS comment_count
    FROM memes m JOIN users u ON u.id = m.uid ${where}
    ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args, PAGE_SIZE, (page - 1) * PAGE_SIZE);

  // Only the posts on this page: counting every reaction in the table made each feed request slower as the board grew.
  const ids = memes.map((m) => m.id);
  const counts = {};
  const mine = {};
  if (ids.length) {
    const marks = ids.map(() => '?').join(',');
    for (const r of db.prepare(`SELECT meme_id, emoji, COUNT(*) AS n FROM reactions WHERE meme_id IN (${marks}) GROUP BY meme_id, emoji`).all(...ids)) {
      (counts[r.meme_id] ??= {})[r.emoji] = r.n;
    }
    if (req.user) {
      for (const r of db.prepare(`SELECT meme_id, emoji FROM reactions WHERE uid = ? AND meme_id IN (${marks})`).all(req.user.id, ...ids)) {
        mine[r.meme_id] = r.emoji;
      }
    }
  }
  res.json({
    memes: memes.map(({ uid, ...m }) => ({
      ...withAvatar(m),
      can_delete: canDelete(req.user, uid),
      file: m.file ? `/uploads/${m.file}` : null,
      reactions: counts[m.id] || {},
      mine: mine[m.id] || null,
    })),
    page,
    pages,
    total,
  });
});

// Same emoji again removes the reaction, a different emoji replaces it. Table and column names are constants below, never user input.
// A reaction is a default emoji, or a custom one written :name: that exists on this board.
const EMOJI_NAME = /^[a-z0-9_]{2,24}$/;
function validEmoji(e) {
  if (typeof e !== 'string') return false;
  if (ALL_EMOJIS.has(e)) return true;
  const m = /^:([a-z0-9_]{2,24}):$/.exec(e);
  return Boolean(m && db.prepare('SELECT 1 FROM custom_emojis WHERE name = ?').get(m[1]));
}
function toggleReaction(table, idCol, id, uid, emoji) {
  const cur = db.prepare(`SELECT emoji FROM ${table} WHERE ${idCol} = ? AND uid = ?`).get(id, uid);
  if (cur?.emoji === emoji) {
    db.prepare(`DELETE FROM ${table} WHERE ${idCol} = ? AND uid = ?`).run(id, uid);
  } else {
    db.prepare(`INSERT OR REPLACE INTO ${table} (${idCol}, uid, emoji) VALUES (?, ?, ?)`).run(id, uid, emoji);
  }
}

app.put('/api/memes/:id/react', requireUser, (req, res) => {
  const id = memeOr404(req, res);
  if (id === null) return;
  const emoji = req.body?.emoji;
  if (!validEmoji(emoji)) return res.status(400).json({ error: 'Unknown reaction' });
  toggleReaction('reactions', 'meme_id', id, req.user.id, emoji);
  res.json({ ok: true });
});

// ---- comments ----
const commentOr404 = (req, res) => {
  const id = Number(req.params.id);
  if (Number.isInteger(id) && db.prepare('SELECT 1 FROM comments WHERE id = ?').get(id)) return id;
  res.status(404).json({ error: 'Comment not found' });
  return null;
};

app.get('/api/memes/:id/comments', (req, res) => {
  const id = memeOr404(req, res);
  if (id === null) return;
  const rows = db.prepare(`
    SELECT c.id, c.uid, c.parent_id, c.body, c.created, c.image, ${SELECT_AUTHOR}
    FROM comments c JOIN users u ON u.id = c.uid
    WHERE c.meme_id = ? ORDER BY c.id`).all(id);
  const counts = {};
  for (const r of db.prepare(`
    SELECT cr.comment_id, cr.emoji, COUNT(*) AS n FROM comment_reactions cr
    JOIN comments c ON c.id = cr.comment_id WHERE c.meme_id = ?
    GROUP BY cr.comment_id, cr.emoji`).all(id)) {
    (counts[r.comment_id] ??= {})[r.emoji] = r.n;
  }
  const mine = {};
  if (req.user) {
    for (const r of db.prepare(`
      SELECT cr.comment_id, cr.emoji FROM comment_reactions cr
      JOIN comments c ON c.id = cr.comment_id WHERE c.meme_id = ? AND cr.uid = ?`).all(id, req.user.id)) {
      mine[r.comment_id] = r.emoji;
    }
  }
  const items = rows.map(({ uid, ...c }) => ({
    ...withAvatar(c),
    can_delete: canDelete(req.user, uid),
    image: c.image ? `/uploads/${c.image}` : null,
    reactions: counts[c.id] || {},
    mine: mine[c.id] || null,
  }));
  // No ?page: the full list, as before. With ?page: 20 top-level comments per page, each with its replies.
  if (req.query.page === undefined) return res.json(items);
  // shortcut: loads every comment of the meme, then slices the page in memory; move the slice into SQL once a meme passes ~1000 comments
  const roots = items.filter((c) => c.parent_id === null);
  const pages = Math.max(1, Math.ceil(roots.length / COMMENT_PAGE));
  const page = Math.min(Math.max(1, Number.parseInt(req.query.page, 10) || 1), pages);
  const shown = new Set(roots.slice((page - 1) * COMMENT_PAGE, page * COMMENT_PAGE).map((c) => c.id));
  const comments = items.filter((c) => shown.has(c.id) || shown.has(c.parent_id));
  res.json({ comments, page, pages, total: roots.length, count: items.length });
});

// Replies go one level deep: a reply's parent must be a top-level comment on the same meme.
// A comment can be text, an image, or both. Form posts carry body, parentId and an optional image file.
app.post('/api/memes/:id/comments', requireUser, commentUpload.single('image'), async (req, res) => {
  const id = memeOr404(req, res);
  if (id === null) return;
  const body = String(req.body?.body ?? '').trim().slice(0, 500);
  const rawParent = req.body?.parentId;
  const parentId = rawParent == null || rawParent === '' ? null : Number(rawParent);
  // Why this comment can't be saved right now, or null. Checked before the image is saved, and again just before the insert.
  const problem = () => {
    if (!db.prepare('SELECT 1 FROM memes WHERE id = ?').get(id)) return { status: 404, error: 'Meme not found' };
    if (parentId === null) return null;
    const parent = Number.isInteger(parentId)
      ? db.prepare('SELECT parent_id FROM comments WHERE id = ? AND meme_id = ?').get(parentId, id)
      : null;
    if (!parent) return { status: 400, error: 'Reply target not found' };
    if (parent.parent_id !== null) return { status: 400, error: 'Replies go one level deep' };
    return null;
  };
  const early = problem();
  if (early) return res.status(early.status).json({ error: early.error });
  if (!body && !req.file && !req.body?.gifUrl) return res.status(400).json({ error: 'Write something or attach an image or GIF' });
  let image = null;
  if (req.file) {
    image = await saveImage(req.file.buffer);
    if (!image) return res.status(400).json({ error: 'That file is not a valid image' });
  } else if (req.body?.gifUrl) {
    image = await saveRemoteGif(String(req.body.gifUrl));
    if (!image) return res.status(400).json({ error: 'That GIF could not be added. Pick another one.' });
  }
  // The meme or parent may have been deleted while the image was saving. This check and the insert below run without an await between them.
  const late = problem();
  if (late) {
    await removeUploads([image]);
    return res.status(late.status).json({ error: late.error });
  }
  const r = db.prepare('INSERT INTO comments (meme_id, uid, body, created, parent_id, image) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, req.user.id, body, now(), parentId, image);
  res.json({ ok: true, id: Number(r.lastInsertRowid) });
});

app.put('/api/comments/:id/react', requireUser, (req, res) => {
  const id = commentOr404(req, res);
  if (id === null) return;
  const emoji = req.body?.emoji;
  if (!validEmoji(emoji)) return res.status(400).json({ error: 'Unknown reaction' });
  toggleReaction('comment_reactions', 'comment_id', id, req.user.id, emoji);
  res.json({ ok: true });
});

// ---- custom emojis: anyone logged in can add one; they work as reactions and as :name: in posts and comments ----
const MAX_EMOJIS = 300; // whole board
const MAX_EMOJIS_PER_USER = 30;
const emojiUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 512 * 1024, files: 1, fields: 1, parts: 2, fieldSize: 200, fieldNameSize: 100 },
  fileFilter: (req, file, cb) => cb(null, IMAGE_MIME.has(file.mimetype)),
});
// Emojis are shrunk to fit 128x128 and re-encoded (animation kept), which also strips metadata.
async function saveEmoji(buffer) {
  try {
    const meta = await sharp(buffer, { limitInputPixels: 40e6 }).metadata();
    if (!SHARP_EXT[meta.format]) return null;
    const out = await sharp(buffer, { animated: true, limitInputPixels: 40e6 })
      .rotate()
      .resize(128, 128, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 90 })
      .timeout({ seconds: 10 })
      .toBuffer();
    const filename = 'emoji-' + crypto.randomBytes(12).toString('hex') + '.webp';
    await fs.promises.writeFile(path.join(UPLOAD_DIR, filename), out);
    return filename;
  } catch {
    return null;
  }
}

app.get('/api/emojis', (req, res) => {
  const rows = db.prepare(`
    SELECT e.name, e.file, e.uid, ${SELECT_AUTHOR}
    FROM custom_emojis e JOIN users u ON u.id = e.uid ORDER BY e.name`).all();
  res.json({
    defaults: EMOJIS,
    custom: rows.map(({ uid, file, ...e }) => ({ ...withAvatar(e), url: `/uploads/${file}`, can_delete: canDelete(req.user, uid) })),
  });
});

app.post('/api/emojis', requireUser, emojiUpload.single('image'), async (req, res) => {
  const name = String(req.body?.name ?? '').trim().toLowerCase().replace(/^:|:$/g, '');
  if (!EMOJI_NAME.test(name)) return res.status(400).json({ error: 'Name: 2-24 letters, numbers or _' });
  if (!req.file) return res.status(400).json({ error: 'Pick an image (jpg, png, gif or webp, max 512 KB)' });
  if (db.prepare('SELECT COUNT(*) AS n FROM custom_emojis').get().n >= MAX_EMOJIS) return res.status(400).json({ error: 'The emoji list is full' });
  if (db.prepare('SELECT COUNT(*) AS n FROM custom_emojis WHERE uid = ?').get(req.user.id).n >= MAX_EMOJIS_PER_USER) {
    return res.status(400).json({ error: `You can add up to ${MAX_EMOJIS_PER_USER} emojis` });
  }
  if (db.prepare('SELECT 1 FROM custom_emojis WHERE name = ?').get(name)) return res.status(409).json({ error: 'That name is taken' });
  const file = await saveEmoji(req.file.buffer);
  if (!file) return res.status(400).json({ error: 'That file is not a valid image' });
  // The caps are enforced by the insert itself. Checking above, before the image was processed, isn't enough:
  // a burst of parallel uploads could all pass that check. One statement counts and inserts together.
  let added;
  try {
    added = db.prepare(`INSERT INTO custom_emojis (name, file, uid, created)
      SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM custom_emojis) < ? AND (SELECT COUNT(*) FROM custom_emojis WHERE uid = ?) < ?`)
      .run(name, file, req.user.id, now(), MAX_EMOJIS, req.user.id, MAX_EMOJIS_PER_USER).changes;
  } catch {
    await removeUploads([file]); // someone took the name while the image was being processed
    return res.status(409).json({ error: 'That name is taken' });
  }
  if (!added) {
    await removeUploads([file]);
    return res.status(400).json({ error: 'The emoji list is full, or you have reached your limit' });
  }
  res.json({ ok: true, name });
});

app.delete('/api/emojis/:name', requireUser, async (req, res) => {
  const name = req.params.name;
  const row = EMOJI_NAME.test(name) ? db.prepare('SELECT uid, file FROM custom_emojis WHERE name = ?').get(name) : null;
  if (!row) return res.status(404).json({ error: 'Emoji not found' });
  if (!canDelete(req.user, row.uid)) return res.status(403).json({ error: 'You can only delete your own emojis' });
  const code = `:${name}:`;
  db.prepare('DELETE FROM reactions WHERE emoji = ?').run(code);
  db.prepare('DELETE FROM comment_reactions WHERE emoji = ?').run(code);
  db.prepare('DELETE FROM custom_emojis WHERE name = ?').run(name);
  await removeUploads([row.file]);
  res.json({ ok: true });
});

// Shared settings the frontend needs, so the emoji list and page size live only here.
app.get('/api/config', (req, res) => res.json({ emojis: EMOJIS, emojiData: EMOJI_DATA, pageSize: PAGE_SIZE, video: VIDEO_OK }));

// ---- moderation: authors and admins can delete; files go with the rows that use them ----
app.delete('/api/memes/:id', requireUser, async (req, res) => {
  const id = memeOr404(req, res);
  if (id === null) return;
  const meme = db.prepare('SELECT uid, file FROM memes WHERE id = ?').get(id);
  if (!canDelete(req.user, meme.uid)) return res.status(403).json({ error: 'You can only delete your own posts' });
  const commentImages = db.prepare('SELECT image FROM comments WHERE meme_id = ?').all(id).map((r) => r.image);
  db.prepare('DELETE FROM memes WHERE id = ?').run(id); // comments and reactions cascade
  await removeUploads([meme.file, ...commentImages]);
  res.json({ ok: true });
});

app.delete('/api/comments/:id', requireUser, async (req, res) => {
  const id = commentOr404(req, res);
  if (id === null) return;
  const comment = db.prepare('SELECT uid FROM comments WHERE id = ?').get(id);
  if (!canDelete(req.user, comment.uid)) return res.status(403).json({ error: 'You can only delete your own comments' });
  const images = db.prepare('SELECT image FROM comments WHERE id = ? OR parent_id = ?').all(id, id).map((r) => r.image);
  db.prepare('DELETE FROM comments WHERE id = ?').run(id); // replies and reactions cascade
  await removeUploads(images);
  res.json({ ok: true });
});

// ---- profile pictures: re-encoded to 256x256 WebP (square crop, first frame of a gif, metadata stripped) ----
const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1, fields: 0, parts: 1, fieldNameSize: 100 },
  fileFilter: (req, file, cb) => cb(null, IMAGE_MIME.has(file.mimetype)),
});
async function saveAvatar(buffer) {
  try {
    const meta = await sharp(buffer, { limitInputPixels: 40e6 }).metadata();
    if (!SHARP_EXT[meta.format]) return null;
    const out = await sharp(buffer, { limitInputPixels: 40e6 })
      .rotate()
      .resize(256, 256, { fit: 'cover' })
      .webp({ quality: 90 })
      .timeout({ seconds: 10 })
      .toBuffer();
    const filename = crypto.randomBytes(16).toString('hex') + '.webp';
    await fs.promises.writeFile(path.join(AVATAR_DIR, filename), out);
    return filename;
  } catch {
    return null;
  }
}
const removeAvatars = (files) => Promise.all(files.filter(Boolean).map((f) =>
  fs.promises.unlink(path.join(AVATAR_DIR, f)).catch(() => {})));

app.post('/api/me/avatar', requireUser, avatarUpload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Pick an image (jpg, png, gif or webp, max 2 MB)' });
  const file = await saveAvatar(req.file.buffer);
  if (!file) return res.status(400).json({ error: 'That file is not a valid image' });
  const old = db.prepare('SELECT avatar FROM users WHERE id = ?').get(req.user.id)?.avatar;
  db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run(file, req.user.id);
  await removeAvatars([old]);
  res.json({ avatar: avatarUrl(file) });
});

async function clearAvatar(uid) {
  const old = db.prepare('SELECT avatar FROM users WHERE id = ?').get(uid)?.avatar;
  db.prepare(`UPDATE users SET avatar = '' WHERE id = ?`).run(uid);
  await removeAvatars([old]);
}
app.delete('/api/me/avatar', requireUser, async (req, res) => {
  await clearAvatar(req.user.id);
  res.json({ ok: true });
});

// ---- admin only: remove a user's picture, or the whole account ----
const requireAdmin = (req, res, next) => (req.user?.is_admin === 1 ? next() : res.status(403).json({ error: 'Moderators only' }));
const userOr404 = (req, res) => {
  const id = Number(req.params.id);
  const u = Number.isInteger(id) ? db.prepare('SELECT id, user_id, avatar FROM users WHERE id = ?').get(id) : null;
  if (!u) res.status(404).json({ error: 'User not found' });
  return u;
};

app.delete('/api/users/:id/avatar', requireUser, requireAdmin, async (req, res) => {
  const u = userOr404(req, res);
  if (!u) return;
  await clearAvatar(u.id);
  res.json({ ok: true });
});

app.delete('/api/users/:id', requireUser, requireAdmin, async (req, res) => {
  const u = userOr404(req, res);
  if (!u) return;
  if (u.id === req.user.id) return res.status(400).json({ error: 'You cannot delete your own account here' });
  const id = u.id;
  // Everything this account owns, plus other people's comments that disappear with its posts or comments.
  const gone = `uid = ? OR meme_id IN (SELECT id FROM memes WHERE uid = ?) OR parent_id IN (SELECT id FROM comments WHERE uid = ?)`;
  const files = [
    ...db.prepare('SELECT file FROM memes WHERE uid = ?').all(id).map((r) => r.file),
    ...db.prepare(`SELECT image FROM comments WHERE ${gone}`).all(id, id, id).map((r) => r.image),
    ...db.prepare('SELECT file FROM custom_emojis WHERE uid = ?').all(id).map((r) => r.file),
  ];
  const names = db.prepare('SELECT name FROM custom_emojis WHERE uid = ?').all(id).map((r) => `:${r.name}:`);
  db.exec('BEGIN');
  try {
    for (const code of names) {
      db.prepare('DELETE FROM reactions WHERE emoji = ?').run(code);
      db.prepare('DELETE FROM comment_reactions WHERE emoji = ?').run(code);
    }
    db.prepare('DELETE FROM reactions WHERE uid = ?').run(id);
    db.prepare('DELETE FROM comment_reactions WHERE uid = ?').run(id);
    db.prepare('DELETE FROM memes WHERE uid = ?').run(id); // their comments and reactions cascade
    db.prepare('DELETE FROM comments WHERE uid = ?').run(id); // replies and reactions cascade
    db.prepare('DELETE FROM custom_emojis WHERE uid = ?').run(id);
    db.prepare('DELETE FROM sessions WHERE uid = ?').run(id);
    db.prepare('DELETE FROM notification_seen WHERE uid = ?').run(id);
    db.prepare('DELETE FROM login_failures WHERE user_id = ?').run(u.user_id);
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  await Promise.all([removeUploads(files), removeAvatars([u.avatar])]);
  announce(req.user.id);
  res.json({ ok: true });
});

// ---- notifications: replies to your comments and comments that @mention you (newest 30, never your own) ----
app.get('/api/notifications', requireUser, (req, res) => {
  const mention = `@${req.user.nickname}#${req.user.tag}`;
  res.json(db.prepare(`
    SELECT * FROM (
      SELECT 'reply' AS type, c.id AS comment_id, c.meme_id, c.body, c.created, u.nickname, u.tag, u.avatar, u.id AS author_id
      FROM comments c JOIN comments p ON p.id = c.parent_id JOIN users u ON u.id = c.uid
      WHERE p.uid = ? AND c.uid != ?
      UNION ALL
      SELECT 'mention', c.id, c.meme_id, c.body, c.created, u.nickname, u.tag, u.avatar, u.id
      FROM comments c JOIN users u ON u.id = c.uid
      WHERE instr(c.body, ?) > 0 AND c.uid != ?
    ) ORDER BY created DESC LIMIT 30`).all(req.user.id, req.user.id, mention, req.user.id).map(withAvatar));
});

// When the account last opened its notifications. Stored on the server so every browser agrees on unread counts.
const seenAt = (uid) => db.prepare('SELECT seen FROM notification_seen WHERE uid = ?').get(uid)?.seen ?? 0;
app.get('/api/notifications/seen', requireUser, (req, res) => res.json({ seen: seenAt(req.user.id) }));
app.put('/api/notifications/seen', requireUser, (req, res) => {
  const now = Date.now();
  db.prepare(`INSERT INTO notification_seen (uid, seen) VALUES (?, ?)
              ON CONFLICT(uid) DO UPDATE SET seen = excluded.seen`).run(req.user.id, now);
  res.json({ seen: now });
});

// Express treats a middleware as an error handler only when it takes four arguments, so `next` stays even though it's unused.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? `Max file size is ${req.path.startsWith('/api/me/avatar') ? 2 : 5} MB` : err.message });
  }
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Bad JSON' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
  console.error(err);
  res.status(500).json({ error: 'Server error' });
});

app.listen(PORT, () => console.log(`privatekotha on http://localhost:${PORT}`));
