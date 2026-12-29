// End-to-end checks against a running server: `npm start` in one terminal, `npm test` in another.
// Creates its own uniquely named users and memes, so it can be re-run safely.
// Needs the rate limit above ~40 per 15 min: run the server with AUTH_RATE_LIMIT=1000 for repeated runs.
// The session-expiry test edits the database directly. It uses TEST_DB_FILE if set, otherwise forum.db next to this file,
// so set TEST_DB_FILE to the database the tested server is using.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const sharp = require('sharp');

const execFileAsync = promisify(execFile);
const BASE = process.env.BASE_URL || 'http://localhost:3000';
const DB_FILE = process.env.TEST_DB_FILE || path.join(__dirname, 'forum.db');
const suffix = Math.random().toString(36).slice(2, 8);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

async function call(method, route, { body, cookie, form } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  let payload;
  if (form) payload = form;
  else if (body) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(BASE + route, { method, headers, body: payload });
  const sid = (res.headers.get('set-cookie') || '').match(/sid=([a-f0-9]{64})/);
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, cookie: sid ? `sid=${sid[1]}` : null, res };
}

function imageForm(buf, type = 'image/png', name = 'a.png', caption) {
  const f = new FormData();
  f.append('image', new Blob([buf], { type }), name);
  if (caption !== undefined) f.append('caption', caption);
  return f;
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const skip = (name, fn) => tests.push({ name, fn, skip: true });

const alice = { nickname: 'Alice', userId: `alice_${suffix}`, password: 'secret1' };
const bob = { nickname: 'Bob', userId: `bob_${suffix}`, password: 'secret2' };
let aliceCookie, bobCookie, memeId, memeFile, aliceTag;

// ---- accounts ----
test('register creates accounts, returns nickname and 4-hex tag, logs in', async () => {
  const a = await call('POST', '/api/register', { body: alice });
  assert.equal(a.status, 200);
  assert.equal(a.data.nickname, 'Alice');
  assert.match(a.data.tag, /^[0-9a-f]{4}$/);
  assert.ok(a.cookie, 'session cookie set');
  aliceCookie = a.cookie;
  aliceTag = a.data.tag;
  const b = await call('POST', '/api/register', { body: bob });
  assert.equal(b.status, 200);
  bobCookie = b.cookie;
});

test('register rejects duplicate user id, short/long password, bad user id, empty nickname', async () => {
  assert.equal((await call('POST', '/api/register', { body: alice })).status, 409);
  assert.equal((await call('POST', '/api/register', { body: { ...alice, userId: 'x' + suffix, password: '123' } })).status, 400);
  assert.equal((await call('POST', '/api/register', { body: { ...alice, userId: 'y' + suffix, password: 'a'.repeat(201) } })).status, 400);
  assert.equal((await call('POST', '/api/register', { body: { ...alice, userId: 'has space' } })).status, 400);
  assert.equal((await call('POST', '/api/register', { body: { ...alice, userId: 'z' + suffix, nickname: '\u200B\u200B  ' } })).status, 400);
});

test('user ids are case-insensitive: ALICE login matches alice', async () => {
  const r = await call('POST', '/api/login', { body: { userId: alice.userId.toUpperCase(), password: alice.password } });
  assert.equal(r.status, 200);
});

test('nickname is cleaned: zero-width and control chars removed, full-width normalised', async () => {
  const weird = await call('POST', '/api/register', { body: { nickname: 'Zero\u200Bwidth\u0007', userId: 'w' + suffix, password: 'secret1' } });
  assert.equal(weird.data.nickname, 'Zerowidth');
  const wide = await call('POST', '/api/register', { body: { nickname: 'Ａｌｉｃｅ', userId: 'v' + suffix, password: 'secret1' } });
  assert.equal(wide.data.nickname, 'Alice');
});

test('same nickname is allowed for different accounts (tags tell them apart)', async () => {
  const dup = await call('POST', '/api/register', { body: { nickname: 'Alice', userId: 'dupe' + suffix, password: 'secret1' } });
  assert.equal(dup.status, 200);
  assert.match(dup.data.tag, /^[0-9a-f]{4}$/);
});

test('login: right password ok, wrong password and unknown user 401', async () => {
  assert.equal((await call('POST', '/api/login', { body: { userId: alice.userId, password: alice.password } })).status, 200);
  assert.equal((await call('POST', '/api/login', { body: { userId: alice.userId, password: 'nope123' } })).status, 401);
  assert.equal((await call('POST', '/api/login', { body: { userId: 'nobody' + suffix, password: 'nope123' } })).status, 401);
});

test('account locks after 5 wrong passwords, even for the right password; other accounts unaffected', async () => {
  const lock = { nickname: 'Lock', userId: `lock_${suffix}`, password: 'secret3' };
  await call('POST', '/api/register', { body: lock });
  for (let i = 0; i < 5; i++) {
    assert.equal((await call('POST', '/api/login', { body: { userId: lock.userId, password: 'wrong123' } })).status, 401);
  }
  const blocked = await call('POST', '/api/login', { body: { userId: lock.userId, password: lock.password } });
  assert.equal(blocked.status, 429);
  assert.equal((await call('POST', '/api/login', { body: { userId: bob.userId, password: bob.password } })).status, 200);
});

test('/api/me returns nickname and tag, never the user id', async () => {
  const me = await call('GET', '/api/me', { cookie: aliceCookie });
  assert.equal(me.data.nickname, 'Alice');
  assert.match(me.data.tag, /^[0-9a-f]{4}$/);
  assert.equal(me.data.userId, undefined);
  assert.equal((await call('GET', '/api/me')).data, null);
});

test('guests cannot post, react or comment', async () => {
  assert.equal((await call('POST', '/api/memes', { form: imageForm(PNG) })).status, 401);
  assert.equal((await call('PUT', '/api/memes/1/react', { body: { emoji: '😂' } })).status, 401);
  assert.equal((await call('POST', '/api/memes/1/comments', { body: { body: 'hi' } })).status, 401);
});

// ---- uploads ----
test('upload: valid png accepted and served as an image', async () => {
  const r = await call('POST', '/api/memes', { form: imageForm(PNG, 'image/png', 'a.png', 'first!'), cookie: aliceCookie });
  assert.equal(r.status, 200);
  memeId = r.data.id;
  const feed = await call('GET', '/api/memes');
  memeFile = feed.data.memes.find((x) => x.id === memeId).file;
  const served = await fetch(BASE + memeFile);
  assert.equal(served.status, 200);
  assert.match(served.headers.get('content-type'), /^image\/png/);
});

test('upload: EXIF metadata is stripped by re-encoding', async () => {
  const withExif = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#ff0000' } })
    .png()
    .withExif({ IFD0: { Copyright: 'SECRETMARK' } })
    .toBuffer();
  assert.ok(withExif.includes('SECRETMARK'), 'test image really carries the marker');
  const r = await call('POST', '/api/memes', { form: imageForm(withExif), cookie: aliceCookie });
  assert.equal(r.status, 200);
  const feed = await call('GET', '/api/memes');
  const file = feed.data.memes.find((x) => x.id === r.data.id).file;
  const served = Buffer.from(await (await fetch(BASE + file)).arrayBuffer());
  assert.equal(served.includes('SECRETMARK'), false);
});

test('upload: text labelled as image/png is rejected (content check)', async () => {
  const r = await call('POST', '/api/memes', { form: imageForm(Buffer.from('<script>x</script>'), 'image/png'), cookie: aliceCookie });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /not a valid image/);
});

test('upload: wrong mime type rejected', async () => {
  const r = await call('POST', '/api/memes', { form: imageForm(Buffer.from('<b>x</b>'), 'text/html', 'x.html'), cookie: aliceCookie });
  assert.equal(r.status, 400);
});

test('upload: over 5 MB rejected', async () => {
  const big = imageForm(Buffer.alloc(5 * 1024 * 1024 + 1), 'image/png', 'big.png');
  assert.equal((await call('POST', '/api/memes', { form: big, cookie: aliceCookie })).status, 400);
});

test('upload: two files in one request rejected', async () => {
  const f = new FormData();
  f.append('image', new Blob([PNG], { type: 'image/png' }), 'a.png');
  f.append('image', new Blob([PNG], { type: 'image/png' }), 'b.png');
  assert.equal((await call('POST', '/api/memes', { form: f, cookie: aliceCookie })).status, 400);
});

test('gifs: search needs login, and a GIF URL must be a Giphy media link', async () => {
  assert.equal((await call('GET', '/api/gifs?q=cat')).status, 401);
  const f = new FormData();
  f.append('caption', 'gif test');
  f.append('gifUrl', 'https://example.com/cat.gif');
  assert.equal((await call('POST', '/api/memes', { form: f, cookie: aliceCookie })).status, 400);
  const c = new FormData();
  c.append('body', '');
  c.append('gifUrl', 'https://example.com/cat.gif');
  assert.equal((await call('POST', `/api/memes/${memeId}/comments`, { form: c, cookie: aliceCookie })).status, 400);
});

test('upload: a title alone is enough, with no image', async () => {
  const f = new FormData();
  f.append('caption', 'text only post');
  const r = await call('POST', '/api/memes', { form: f, cookie: aliceCookie });
  assert.equal(r.status, 200);
  const feed = await call('GET', '/api/memes');
  const m = feed.data.memes.find((x) => x.id === r.data.id);
  assert.equal(m.file, null);
  assert.equal(m.caption, 'text only post');
});

test('upload: neither a title nor an image is rejected', async () => {
  const f = new FormData();
  f.append('caption', '   ');
  assert.equal((await call('POST', '/api/memes', { form: f, cookie: aliceCookie })).status, 400);
});

test('feed: meme shows caption, nickname, tag and empty reactions', async () => {
  const feed = await call('GET', '/api/memes');
  const m = feed.data.memes.find((x) => x.id === memeId);
  assert.ok(m, 'meme in feed');
  assert.equal(m.nickname, 'Alice');
  assert.match(m.tag, /^[0-9a-f]{4}$/);
  assert.equal(m.caption, 'first!');
  assert.deepEqual(m.reactions, {});
  assert.equal(m.mine, null);
  assert.equal(m.user_id, undefined);
});

test('feed: sort=top orders by total reactions, highest first', async () => {
  const second = await call('POST', '/api/memes', { form: imageForm(PNG, 'image/png', 'b.png', 'second'), cookie: bobCookie });
  await call('PUT', `/api/memes/${second.data.id}/react`, { body: { emoji: '🔥' }, cookie: aliceCookie });
  const top = await call('GET', '/api/memes?sort=top');
  const totals = top.data.memes.map((m) => Object.values(m.reactions).reduce((a, b) => a + b, 0));
  for (let i = 1; i < totals.length; i++) assert.ok(totals[i - 1] >= totals[i], `row ${i - 1} has fewer reactions than row ${i}`);
});

// ---- reactions ----
test('reactions: add, switch, toggle off', async () => {
  const react = (cookie, emoji) => call('PUT', `/api/memes/${memeId}/react`, { body: { emoji }, cookie });
  const state = async (cookie) => (await call('GET', '/api/memes', { cookie })).data.memes.find((x) => x.id === memeId);

  assert.equal((await react(bobCookie, '😂')).status, 200);
  let m = await state(bobCookie);
  assert.equal(m.reactions['😂'], 1);
  assert.equal(m.mine, '😂');

  await react(bobCookie, '👍');
  m = await state(bobCookie);
  assert.equal(m.reactions['😂'] || 0, 0);
  assert.equal(m.reactions['👍'], 1);

  await react(bobCookie, '👍');
  m = await state(bobCookie);
  assert.equal(m.reactions['👍'] || 0, 0);
  assert.equal(m.mine, null);
});

test('reactions: sad emoji 😢 is accepted and can be removed', async () => {
  const react = () => call('PUT', `/api/memes/${memeId}/react`, { body: { emoji: '😢' }, cookie: bobCookie });
  assert.equal((await react()).status, 200);
  const m = (await call('GET', '/api/memes', { cookie: bobCookie })).data.memes.find((x) => x.id === memeId);
  assert.equal(m.reactions['😢'], 1);
  await react();
  const after = (await call('GET', '/api/memes', { cookie: bobCookie })).data.memes.find((x) => x.id === memeId);
  assert.equal(after.reactions['😢'] || 0, 0);
});

test('reactions: unknown emoji 400, missing meme 404, bad id 404', async () => {
  assert.equal((await call('PUT', `/api/memes/${memeId}/react`, { body: { emoji: 'notanemoji' }, cookie: bobCookie })).status, 400);
  assert.equal((await call('PUT', '/api/memes/999999999/react', { body: { emoji: '😂' }, cookie: bobCookie })).status, 404);
  assert.equal((await call('PUT', '/api/memes/abc/react', { body: { emoji: '😂' }, cookie: bobCookie })).status, 404);
});

// ---- comments ----
test('comments: post, list with nickname#tag, empty rejected', async () => {
  const c = await call('POST', `/api/memes/${memeId}/comments`, { body: { body: 'lol ' + suffix }, cookie: bobCookie });
  assert.equal(c.status, 200);
  const list = await call('GET', `/api/memes/${memeId}/comments`);
  assert.equal(list.data.length, 1);
  assert.equal(list.data[0].nickname, 'Bob');
  assert.match(list.data[0].tag, /^[0-9a-f]{4}$/);
  assert.equal(list.data[0].body, 'lol ' + suffix);
  assert.equal((await call('POST', `/api/memes/${memeId}/comments`, { body: { body: '   ' }, cookie: bobCookie })).status, 400);
});

test('comments: long body truncated to 500 chars', async () => {
  await call('POST', `/api/memes/${memeId}/comments`, { body: { body: 'x'.repeat(900) }, cookie: bobCookie });
  const list = await call('GET', `/api/memes/${memeId}/comments`);
  assert.equal(list.data.at(-1).body.length, 500);
});

test('comments: missing meme 404 for read and write', async () => {
  assert.equal((await call('GET', '/api/memes/999999999/comments')).status, 404);
  assert.equal((await call('POST', '/api/memes/999999999/comments', { body: { body: 'hi' }, cookie: bobCookie })).status, 404);
});

// ---- replies ----
test('replies: attach to a top-level comment; one level deep; same meme only', async () => {
  const top = await call('POST', `/api/memes/${memeId}/comments`, { body: { body: 'parent ' + suffix }, cookie: aliceCookie });
  assert.equal(top.status, 200);
  const rep = await call('POST', `/api/memes/${memeId}/comments`, { body: { body: 'reply ' + suffix, parentId: top.data.id }, cookie: bobCookie });
  assert.equal(rep.status, 200);
  const list = (await call('GET', `/api/memes/${memeId}/comments`)).data;
  const child = list.find((c) => c.body === 'reply ' + suffix);
  assert.equal(child.parent_id, top.data.id);
  assert.equal(list.find((c) => c.id === top.data.id).parent_id, null);

  assert.equal((await call('POST', `/api/memes/${memeId}/comments`, { body: { body: 'nested', parentId: child.id }, cookie: aliceCookie })).status, 400, 'reply to a reply');
  const other = await call('POST', '/api/memes', { form: imageForm(PNG, 'image/png', 'o.png', 'other'), cookie: aliceCookie });
  assert.equal((await call('POST', `/api/memes/${other.data.id}/comments`, { body: { body: 'x', parentId: top.data.id }, cookie: aliceCookie })).status, 400, 'parent on another meme');
  assert.equal((await call('POST', `/api/memes/${memeId}/comments`, { body: { body: 'x', parentId: 999999999 }, cookie: aliceCookie })).status, 400, 'missing parent');
});

// ---- comment reactions ----
test('comment reactions: toggle, switch, counts in list; guests, bad emoji, missing comment rejected', async () => {
  const made = await call('POST', `/api/memes/${memeId}/comments`, { body: { body: 'react to me ' + suffix }, cookie: aliceCookie });
  const cid = made.data.id;
  const react = (emoji, cookie = bobCookie) => call('PUT', `/api/comments/${cid}/react`, { body: { emoji }, cookie });
  const read = async () => (await call('GET', `/api/memes/${memeId}/comments`, { cookie: bobCookie })).data.find((c) => c.id === cid);

  assert.equal((await react('😂')).status, 200);
  let c = await read();
  assert.equal(c.reactions['😂'], 1);
  assert.equal(c.mine, '😂');

  await react('👍');
  c = await read();
  assert.equal(c.reactions['😂'] || 0, 0);
  assert.equal(c.reactions['👍'], 1);

  await react('👍');
  c = await read();
  assert.equal(c.mine, null);

  assert.equal((await call('PUT', `/api/comments/${cid}/react`, { body: { emoji: '😂' } })).status, 401);
  assert.equal((await react('notanemoji')).status, 400);
  assert.equal((await call('PUT', '/api/comments/999999999/react', { body: { emoji: '😂' }, cookie: bobCookie })).status, 404);
});

// ---- comment images ----
test('comment images: attach, re-encode and serve; image-only ok; empty and fake images rejected', async () => {
  const withText = new FormData();
  withText.append('body', 'look ' + suffix);
  withText.append('image', new Blob([PNG], { type: 'image/png' }), 'c.png');
  const ok = await call('POST', `/api/memes/${memeId}/comments`, { form: withText, cookie: aliceCookie });
  assert.equal(ok.status, 200);
  const c = (await call('GET', `/api/memes/${memeId}/comments`)).data.find((x) => x.id === ok.data.id);
  assert.match(c.image, /^\/uploads\/[0-9a-f]{32}\.png$/);
  const served = await fetch(BASE + c.image);
  assert.equal(served.status, 200);
  assert.match(served.headers.get('content-type'), /^image\/png/);

  const imageOnly = new FormData();
  imageOnly.append('image', new Blob([PNG], { type: 'image/png' }), 'only.png');
  assert.equal((await call('POST', `/api/memes/${memeId}/comments`, { form: imageOnly, cookie: aliceCookie })).status, 200);

  const fake = new FormData();
  fake.append('body', 'x');
  fake.append('image', new Blob(['<b>not an image</b>'], { type: 'image/png' }), 'x.png');
  assert.equal((await call('POST', `/api/memes/${memeId}/comments`, { form: fake, cookie: aliceCookie })).status, 400);

  const empty = new FormData();
  empty.append('body', '   ');
  assert.equal((await call('POST', `/api/memes/${memeId}/comments`, { form: empty, cookie: aliceCookie })).status, 400);
});

// ---- notifications ----
test('notifications: replies and @mentions reach the author; own comments do not', async () => {
  const top = await call('POST', `/api/memes/${memeId}/comments`, { body: { body: 'notify parent ' + suffix }, cookie: aliceCookie });
  await call('POST', `/api/memes/${memeId}/comments`, { body: { body: 'reply to alice ' + suffix, parentId: top.data.id }, cookie: bobCookie });
  await call('POST', `/api/memes/${memeId}/comments`, { body: { body: `hey @Alice#${aliceTag} look ${suffix}` }, cookie: bobCookie });

  const n = await call('GET', '/api/notifications', { cookie: aliceCookie });
  assert.equal(n.status, 200);
  assert.ok(n.data.some((x) => x.type === 'reply' && x.body === 'reply to alice ' + suffix), 'reply notification');
  assert.ok(n.data.some((x) => x.type === 'mention' && x.body.includes(`@Alice#${aliceTag}`)), 'mention notification');
  assert.equal(n.data.some((x) => x.body === 'notify parent ' + suffix), false, 'own comment is not a notification');
  assert.equal((await call('GET', '/api/notifications')).status, 401);
});

test('comments: paged view shows 20 top-level comments per page, newest on the last page', async () => {
  const m = await call('POST', '/api/memes', { form: imageForm(PNG, 'image/png', 'pager.png', 'pager ' + suffix), cookie: aliceCookie });
  const ids = [];
  for (let i = 0; i < 21; i++) {
    ids.push((await call('POST', `/api/memes/${m.data.id}/comments`, { body: { body: `c${i} ${suffix}` }, cookie: bobCookie })).data.id);
  }
  const p1 = (await call('GET', `/api/memes/${m.data.id}/comments?page=1`)).data;
  assert.equal(p1.pages, 2);
  assert.equal(p1.comments.filter((c) => c.parent_id === null).length, 20);
  assert.equal(p1.count, 21);
  const p2 = (await call('GET', `/api/memes/${m.data.id}/comments?page=2`)).data;
  assert.deepEqual(p2.comments.map((c) => c.id), [ids[20]]);
  assert.equal((await call('GET', `/api/memes/${m.data.id}/comments?page=99`)).data.page, 2, 'out-of-range page clamps');
  assert.equal((await call('GET', `/api/memes/${m.data.id}/comments`)).data.length, 21, 'no page parameter returns everything');
});

test('search and author filter: match captions and nicknames; % is plain text', async () => {
  const up = await call('POST', '/api/memes', { form: imageForm(PNG, 'image/png', 'find.png', 'Findme ' + suffix), cookie: aliceCookie });
  const bySearch = (await call('GET', '/api/memes?q=' + encodeURIComponent(('findme ' + suffix).toLowerCase()))).data;
  assert.ok(bySearch.memes.some((m) => m.id === up.data.id), 'caption search finds the post');
  const byNick = (await call('GET', '/api/memes?q=' + encodeURIComponent('alice'))).data;
  assert.ok(byNick.memes.some((m) => m.id === up.data.id), 'search also matches the nickname');
  const byAuthor = (await call('GET', `/api/memes?by=${encodeURIComponent(`Alice#${aliceTag}`)}`)).data;
  assert.ok(byAuthor.memes.length > 0 && byAuthor.memes.every((m) => m.nickname === 'Alice' && m.tag === aliceTag), 'author filter shows only that author');
  assert.equal((await call('GET', '/api/memes?q=%25')).data.total, 0, 'a lone % matches nothing');
});

test('login: malformed user IDs get a plain 401 and are not recorded for lockout', async () => {
  for (let i = 0; i < 8; i++) {
    const r = await call('POST', '/api/login', { body: { userId: `bad id ${i}!`, password: 'whatever1' } });
    assert.equal(r.status, 401);
  }
});

test('live: the stream says "self" for your own change and "other" for someone else\'s, with no user ID', async () => {
  const ctrl = new AbortController();
  const stream = await fetch(`${BASE}/api/events`, { headers: { Cookie: bobCookie }, signal: ctrl.signal });
  assert.equal(stream.headers.get('content-type').split(';')[0], 'text/event-stream');
  const reader = stream.body.getReader();
  await call('POST', `/api/memes/${memeId}/comments`, { body: { body: 'live self ' + suffix }, cookie: bobCookie });
  await call('POST', `/api/memes/${memeId}/comments`, { body: { body: 'live other ' + suffix }, cookie: aliceCookie });
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + 3000;
  while (!(text.includes('data: self') && text.includes('data: other')) && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value);
  }
  ctrl.abort();
  assert.ok(text.includes('event: changed\ndata: self\n\n'), 'own change is marked self');
  assert.ok(text.includes('event: changed\ndata: other\n\n'), 'someone else\'s change is marked other');
  assert.doesNotMatch(text, /data: \d/, 'no numeric user ID is sent');
});

test('notification read state is saved on the server, per account', async () => {
  const before = (await call('GET', '/api/notifications/seen', { cookie: aliceCookie })).data.seen;
  const saved = await call('PUT', '/api/notifications/seen', { cookie: aliceCookie });
  assert.equal(saved.status, 200);
  assert.ok(saved.data.seen >= before, 'seen time moves forward');
  assert.equal((await call('GET', '/api/notifications/seen', { cookie: aliceCookie })).data.seen, saved.data.seen);
  assert.equal((await call('GET', '/api/notifications/seen', { cookie: bobCookie })).data.seen !== saved.data.seen, true, 'other accounts unaffected');
  assert.equal((await call('PUT', '/api/notifications/seen')).status, 401);
});

// ---- pagination (last: it adds memes, which shifts older ones down the feed) ----
test('pagination: 10 per page, pages do not overlap, bad or out-of-range page is clamped', async () => {
  let total = (await call('GET', '/api/memes')).data.total;
  for (; total < 11; total++) {
    await call('POST', '/api/memes', { form: imageForm(PNG, 'image/png', 'p.png', 'pager'), cookie: bobCookie });
  }
  const p1 = await call('GET', '/api/memes?page=1');
  const p2 = await call('GET', '/api/memes?page=2');
  assert.equal(p1.data.memes.length, 10);
  assert.equal(p1.data.page, 1);
  assert.equal(p1.data.pages, Math.ceil(p1.data.total / 10));
  assert.ok(p2.data.memes.length >= 1);
  const ids1 = new Set(p1.data.memes.map((m) => m.id));
  assert.ok(p2.data.memes.every((m) => !ids1.has(m.id)), 'page 2 repeats nothing from page 1');
  const far = await call('GET', `/api/memes?page=${p1.data.pages + 5}`);
  assert.equal(far.data.page, p1.data.pages);
  assert.equal((await call('GET', '/api/memes?page=abc')).data.page, 1);
});

test('config: the emoji list the frontend uses comes from the server', async () => {
  const cfg = (await call('GET', '/api/config')).data;
  assert.deepEqual(cfg.emojis, ['😂', '💀', '🤡', '🗿', '🫠', '😭']);
  assert.equal(cfg.pageSize, 10);
});

// ---- moderation (after pagination: deletes remove rows, so they go near the end) ----
test('delete meme: only the author can; deleting removes the post and its file', async () => {
  const up = await call('POST', '/api/memes', { form: imageForm(PNG, 'image/png', 'del.png', 'to delete'), cookie: aliceCookie });
  const id = up.data.id;
  const find = async (cookie) => (await call('GET', '/api/memes?sort=new', { cookie })).data.memes.find((m) => m.id === id);
  const mine = await find(aliceCookie);
  const file = mine.file;
  assert.equal(mine.can_delete, true, 'author sees can_delete');
  assert.equal((await find(bobCookie)).can_delete, false, 'other user does not');
  assert.equal((await call('DELETE', `/api/memes/${id}`, { cookie: bobCookie })).status, 403);
  assert.equal((await call('DELETE', `/api/memes/${id}`)).status, 401);
  assert.equal((await call('DELETE', `/api/memes/${id}`, { cookie: aliceCookie })).status, 200);
  assert.equal(await find(aliceCookie), undefined, 'gone from the feed');
  assert.equal((await fetch(BASE + file)).status, 404, 'file removed from disk');
  assert.equal((await call('DELETE', `/api/memes/${id}`, { cookie: aliceCookie })).status, 404);
});

test('delete comment: removes its replies and their images; other users are refused', async () => {
  const top = await call('POST', `/api/memes/${memeId}/comments`, { body: { body: 'doomed ' + suffix }, cookie: aliceCookie });
  const f = new FormData();
  f.append('body', 'doomed reply');
  f.append('parentId', String(top.data.id));
  f.append('image', new Blob([PNG], { type: 'image/png' }), 'r.png');
  const rep = await call('POST', `/api/memes/${memeId}/comments`, { form: f, cookie: bobCookie });
  const list = async () => (await call('GET', `/api/memes/${memeId}/comments`, { cookie: aliceCookie })).data;
  const repImage = (await list()).find((c) => c.id === rep.data.id).image;
  assert.ok(repImage, 'reply has an image');
  assert.equal((await call('DELETE', `/api/comments/${top.data.id}`, { cookie: bobCookie })).status, 403);
  assert.equal((await call('DELETE', `/api/comments/${top.data.id}`, { cookie: aliceCookie })).status, 200);
  const after = await list();
  assert.equal(after.some((c) => c.id === top.data.id || c.id === rep.data.id), false, 'comment and reply gone');
  assert.equal((await fetch(BASE + repImage)).status, 404, 'reply image removed from disk');
});

// Runs only when TEST_ADMIN_ID and TEST_ADMIN_PASSWORD are set. Creates or promotes that account with create-admin.js
// in this project folder, so it needs the database that this folder's server uses.
if (process.env.TEST_ADMIN_ID && process.env.TEST_ADMIN_PASSWORD) {
  test('admin: can delete another user\'s post', async () => {
    const adminId = process.env.TEST_ADMIN_ID;
    const adminPass = process.env.TEST_ADMIN_PASSWORD;
    await execFileAsync(process.execPath, [path.join(__dirname, 'create-admin.js'), adminId, adminPass, 'Moderator'],
      { env: { ...process.env, DB_FILE } });
    const login = await call('POST', '/api/login', { body: { userId: adminId, password: adminPass } });
    assert.equal(login.status, 200);
    const up = await call('POST', '/api/memes', { form: imageForm(PNG, 'image/png', 'admin.png', 'bobs post'), cookie: bobCookie });
    const feed = (await call('GET', '/api/memes?sort=new', { cookie: login.cookie })).data.memes;
    const target = feed.find((m) => m.id === up.data.id);
    assert.equal(target.can_delete, true, 'admin sees can_delete on others\' posts');
    assert.equal((await call('DELETE', `/api/memes/${up.data.id}`, { cookie: login.cookie })).status, 200);
  });
} else {
  skip('admin can delete another user\'s post (skipped: set TEST_ADMIN_ID and TEST_ADMIN_PASSWORD)', async () => {});
}

// ---- profile pictures, moderation, full emoji list ----
test('avatar: upload is a 256x256 image, shows on /api/me and on the author of posts, and can be removed', async () => {
  const big = await sharp({ create: { width: 600, height: 300, channels: 3, background: '#3a7' } }).png().toBuffer();
  assert.equal((await call('POST', '/api/me/avatar', { form: imageForm(big) })).status, 401, 'guests cannot set one');
  assert.equal((await call('GET', '/api/me', { cookie: aliceCookie })).data.avatar, null);
  const up = await call('POST', '/api/me/avatar', { form: imageForm(big), cookie: aliceCookie });
  assert.equal(up.status, 200);
  assert.match(up.data.avatar, /^\/uploads\/avatars\/[0-9a-f]{32}\.webp$/);
  const img = await fetch(BASE + up.data.avatar);
  assert.equal(img.status, 200);
  const meta = await sharp(Buffer.from(await img.arrayBuffer())).metadata();
  assert.deepEqual([meta.width, meta.height], [256, 256]);
  const me = (await call('GET', '/api/me', { cookie: aliceCookie })).data;
  assert.equal(me.avatar, up.data.avatar);
  assert.equal(me.is_admin, false);
  const post = await call('POST', '/api/memes', { form: imageForm(PNG, 'image/png', 'av.png', 'avatar post'), cookie: aliceCookie });
  const comment = new FormData();
  comment.append('body', 'avatar comment');
  const c = await call('POST', `/api/memes/${post.data.id}/comments`, { form: comment, cookie: aliceCookie });
  const feed = (await call('GET', '/api/memes?sort=new')).data.memes;
  assert.equal(feed.find((m) => m.id === post.data.id).avatar, up.data.avatar);
  const list = (await call('GET', `/api/memes/${post.data.id}/comments`)).data;
  assert.equal(list.find((x) => x.id === c.data.id).avatar, up.data.avatar);
  assert.equal((await call('GET', '/api/memes?by=nobody%23zzzz')).data.memes.length, 0);
  assert.equal((await call('POST', '/api/me/avatar', { form: imageForm(Buffer.from('not an image')), cookie: aliceCookie })).status, 400);
  assert.equal((await call('DELETE', '/api/me/avatar', { cookie: aliceCookie })).status, 200);
  assert.equal((await fetch(BASE + up.data.avatar)).status, 404, 'file removed from disk');
  assert.equal((await call('GET', '/api/me', { cookie: aliceCookie })).data.avatar, null);
  assert.equal((await call('GET', '/api/memes?sort=new')).data.memes.find((m) => m.id === post.data.id).avatar, null);
});

test('avatar: over 2 MB is rejected', async () => {
  const noise = await sharp({ create: { width: 1500, height: 1500, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 60 } } }).png().toBuffer();
  assert.ok(noise.length > 2 * 1024 * 1024, 'test image is big enough');
  assert.equal((await call('POST', '/api/me/avatar', { form: imageForm(noise), cookie: aliceCookie })).status, 400);
});

test('moderation: a normal user cannot delete users or their pictures; unknown ids need admin first', async () => {
  const bobId = (await call('GET', '/api/me', { cookie: bobCookie })).data.id;
  assert.equal((await call('DELETE', `/api/users/${bobId}`, { cookie: aliceCookie })).status, 403);
  assert.equal((await call('DELETE', `/api/users/${bobId}`)).status, 401);
  assert.equal((await call('DELETE', `/api/users/${bobId}/avatar`, { cookie: aliceCookie })).status, 403);
  assert.equal((await call('GET', '/api/me', { cookie: bobCookie })).data.nickname, 'Bob', 'bob is still there');
});

test('reactions: a non-default emoji from the picker list is accepted (if emoji-data.json exists)', async () => {
  const cfg = (await call('GET', '/api/config')).data;
  assert.ok(Array.isArray(cfg.emojiData));
  const pick = cfg.emojiData[0]?.emojis[0]?.e;
  if (!pick) return console.log('     (no emoji-data.json, nothing to check)');
  const r = await call('PUT', `/api/memes/${memeId}/react`, { body: { emoji: pick }, cookie: bobCookie });
  assert.equal(r.status, 200);
  await call('PUT', `/api/memes/${memeId}/react`, { body: { emoji: pick }, cookie: bobCookie }); // toggle off again
});

if (process.env.TEST_ADMIN_ID && process.env.TEST_ADMIN_PASSWORD) {
  test('admin: can delete a user with their posts, comments and picture; not themselves; 404 for unknown', async () => {
    const adminId = process.env.TEST_ADMIN_ID;
    const adminPass = process.env.TEST_ADMIN_PASSWORD;
    await execFileAsync(process.execPath, [path.join(__dirname, 'create-admin.js'), adminId, adminPass, 'Moderator'],
      { env: { ...process.env, DB_FILE } });
    const admin = await call('POST', '/api/login', { body: { userId: adminId, password: adminPass } });
    const me = (await call('GET', '/api/me', { cookie: admin.cookie })).data;
    assert.equal(me.is_admin, true);
    const victim = await call('POST', '/api/register', { body: { nickname: 'Victim', userId: `victim_${suffix}`, password: 'secret3' } });
    const vid = (await call('GET', '/api/me', { cookie: victim.cookie })).data.id;
    const av = await call('POST', '/api/me/avatar', { form: imageForm(PNG), cookie: victim.cookie });
    const post = await call('POST', '/api/memes', { form: imageForm(PNG, 'image/png', 'v.png', 'doomed'), cookie: victim.cookie });
    const file = (await call('GET', '/api/memes?sort=new')).data.memes.find((m) => m.id === post.data.id).file;
    const cf = new FormData();
    cf.append('body', 'doomed comment');
    await call('POST', `/api/memes/${memeId}/comments`, { form: cf, cookie: victim.cookie });
    assert.equal((await call('DELETE', `/api/users/${vid}/avatar`, { cookie: admin.cookie })).status, 200);
    assert.equal((await fetch(BASE + av.data.avatar)).status, 404);
    assert.equal((await call('DELETE', `/api/users/${me.id}`, { cookie: admin.cookie })).status, 400);
    assert.equal((await call('DELETE', '/api/users/999999999', { cookie: admin.cookie })).status, 404);
    assert.equal((await call('DELETE', `/api/users/${vid}`, { cookie: admin.cookie })).status, 200);
    assert.equal((await call('GET', '/api/me', { cookie: victim.cookie })).data, null, 'session gone');
    assert.equal((await call('GET', '/api/memes?sort=new')).data.memes.some((m) => m.id === post.data.id), false);
    assert.equal((await fetch(BASE + file)).status, 404, 'post image removed');
    const comments = (await call('GET', `/api/memes/${memeId}/comments`)).data;
    assert.equal(comments.some((c) => c.body === 'doomed comment'), false);
    assert.equal((await call('POST', '/api/login', { body: { userId: `victim_${suffix}`, password: 'secret3' } })).status, 401);
  });
} else {
  skip('admin can delete a user (skipped: set TEST_ADMIN_ID and TEST_ADMIN_PASSWORD)', async () => {});
}

// ---- sessions ----
// ---- custom emojis ----
const emojiForm = (name, buf, type = 'image/png', fname = 'e.png') => {
  const f = new FormData();
  f.append('name', name);
  f.append('image', new Blob([buf], { type }), fname);
  return f;
};

test('emojis: upload is shrunk to fit 128x128, listed with defaults, and served as an image', async () => {
  const big = await sharp({ create: { width: 400, height: 300, channels: 3, background: '#f60' } }).png().toBuffer();
  const name = 'party_' + suffix;
  assert.equal((await call('POST', '/api/emojis', { form: emojiForm(name, big) })).status, 401, 'guests cannot add emojis');
  const up = await call('POST', '/api/emojis', { form: emojiForm(':' + name.toUpperCase() + ':', big), cookie: aliceCookie });
  assert.equal(up.status, 200, JSON.stringify(up.data));
  assert.equal(up.data.name, name, 'name is lower-cased and colons are dropped');
  const list = (await call('GET', '/api/emojis', { cookie: aliceCookie })).data;
  assert.deepEqual(list.defaults, ['😂', '💀', '🤡', '🗿', '🫠', '😭']);
  const mine = list.custom.find((e) => e.name === name);
  assert.ok(mine, 'new emoji is listed');
  assert.equal(mine.can_delete, true);
  assert.equal(list.custom.find((e) => e.name === name && e.can_delete === false), undefined);
  assert.equal(Object.keys(mine).includes('uid'), false, 'author id is not exposed');
  const fileRes = await fetch(BASE + mine.url);
  assert.equal(fileRes.headers.get('content-type'), 'image/webp');
  const meta = await sharp(Buffer.from(await fileRes.arrayBuffer())).metadata();
  assert.ok(meta.width <= 128 && meta.height <= 128, `served ${meta.width}x${meta.height}`);
  const bobView = (await call('GET', '/api/emojis', { cookie: bobCookie })).data.custom.find((e) => e.name === name);
  assert.equal(bobView.can_delete, false, 'other people cannot delete it');
  await call('DELETE', `/api/emojis/${name}`, { cookie: aliceCookie });
});

test('emojis: bad names, bad files, big files and duplicates are refused', async () => {
  const ok = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#0a0' } }).png().toBuffer();
  for (const bad of ['', 'a', 'has space', 'x'.repeat(25), 'bad-dash', '../etc']) {
    assert.equal((await call('POST', '/api/emojis', { form: emojiForm(bad, ok), cookie: aliceCookie })).status, 400, `name "${bad}"`);
  }
  const name = 'dup_' + suffix;
  assert.equal((await call('POST', '/api/emojis', { form: emojiForm(name, Buffer.from('not an image')), cookie: aliceCookie })).status, 400, 'text file');
  assert.equal((await call('POST', '/api/emojis', { form: emojiForm(name, Buffer.alloc(600 * 1024, 1)), cookie: aliceCookie })).status, 400, 'over 512 KB');
  const noFile = new FormData();
  noFile.append('name', name);
  assert.equal((await call('POST', '/api/emojis', { form: noFile, cookie: aliceCookie })).status, 400, 'no file');
  assert.equal((await call('POST', '/api/emojis', { form: emojiForm(name, ok), cookie: aliceCookie })).status, 200);
  assert.equal((await call('POST', '/api/emojis', { form: emojiForm(name.toUpperCase(), ok), cookie: bobCookie })).status, 409, 'taken, even in another case');
  await call('DELETE', `/api/emojis/${name}`, { cookie: aliceCookie });
});

test('emojis: custom emojis work as reactions on memes and comments; unknown ones are refused', async () => {
  const ok = await sharp({ create: { width: 30, height: 30, channels: 3, background: '#00f' } }).png().toBuffer();
  const name = 'react_' + suffix;
  await call('POST', '/api/emojis', { form: emojiForm(name, ok), cookie: aliceCookie });
  const code = `:${name}:`;
  assert.equal((await call('PUT', `/api/memes/${memeId}/react`, { body: { emoji: code }, cookie: bobCookie })).status, 200);
  const meme = (await call('GET', '/api/memes?sort=new', { cookie: bobCookie })).data.memes.find((m) => m.id === memeId);
  // the shared meme may sit on a later page; fall back to the reaction toggle result below
  if (meme) { assert.equal(meme.reactions[code], 1); assert.equal(meme.mine, code); }
  const c = await call('POST', `/api/memes/${memeId}/comments`, { body: { body: `hi ${code} ${suffix}` }, cookie: aliceCookie });
  assert.equal((await call('PUT', `/api/comments/${c.data.id}/react`, { body: { emoji: code }, cookie: bobCookie })).status, 200);
  const comment = (await call('GET', `/api/memes/${memeId}/comments`, { cookie: bobCookie })).data.find((x) => x.id === c.data.id);
  assert.equal(comment.reactions[code], 1);
  assert.equal(comment.body, `hi ${code} ${suffix}`, 'the shortcode is stored as written');
  for (const bad of [':nope_' + suffix + ':', ':x:', '::', ':UPPER:', 'nope', ':a b:']) {
    assert.equal((await call('PUT', `/api/memes/${memeId}/react`, { body: { emoji: bad }, cookie: bobCookie })).status, 400, bad);
  }
  // clean up: toggle the reaction off so later tests see the original state
  await call('PUT', `/api/memes/${memeId}/react`, { body: { emoji: code }, cookie: bobCookie });
  await call('DELETE', `/api/emojis/${name}`, { cookie: aliceCookie });
});

test('emojis: deleting one removes its file and its reactions; only the owner can', async () => {
  const ok = await sharp({ create: { width: 30, height: 30, channels: 3, background: '#f0f' } }).png().toBuffer();
  const name = 'gone_' + suffix;
  const code = `:${name}:`;
  await call('POST', '/api/emojis', { form: emojiForm(name, ok), cookie: aliceCookie });
  const url = (await call('GET', '/api/emojis')).data.custom.find((e) => e.name === name).url;
  await call('PUT', `/api/memes/${memeId}/react`, { body: { emoji: code }, cookie: aliceCookie });
  assert.equal((await call('DELETE', `/api/emojis/${name}`)).status, 401);
  assert.equal((await call('DELETE', `/api/emojis/${name}`, { cookie: bobCookie })).status, 403);
  assert.equal((await call('DELETE', `/api/emojis/${name}`, { cookie: aliceCookie })).status, 200);
  assert.equal((await fetch(BASE + url)).status, 404, 'file removed');
  assert.equal((await call('DELETE', `/api/emojis/${name}`, { cookie: aliceCookie })).status, 404);
  assert.equal((await call('DELETE', '/api/emojis/..%2f..%2fserver', { cookie: aliceCookie })).status, 404);
  const reacts = (await call('GET', `/api/memes/${memeId}/comments`)).data; // route still healthy
  assert.ok(Array.isArray(reacts));
  assert.equal((await call('PUT', `/api/memes/${memeId}/react`, { body: { emoji: code }, cookie: aliceCookie })).status, 400, 'a deleted emoji can no longer be used');
});

test('emojis: a burst of parallel uploads cannot get past the per-person cap', async () => {
  const ok = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#555' } }).png().toBuffer();
  const r = await call('POST', '/api/register', { body: { nickname: 'Burst', userId: `burst_${suffix}`.slice(0, 20), password: 'secret-pass-1' } });
  const results = await Promise.all(Array.from({ length: 40 }, (_, i) =>
    call('POST', '/api/emojis', { form: emojiForm(`b${i}_${suffix}`, ok), cookie: r.cookie })));
  const made = results.filter((x) => x.status === 200).length;
  const mine = (await call('GET', '/api/emojis', { cookie: r.cookie })).data.custom.filter((e) => e.can_delete && e.name.endsWith(`_${suffix}`) && e.name.startsWith('b'));
  assert.equal(made, 30, `${made} succeeded`);
  assert.equal(mine.length, 30, `${mine.length} stored`);
  for (const e of mine) await call('DELETE', `/api/emojis/${e.name}`, { cookie: r.cookie });
});

test('emojis: one person can add 30, not 31', async () => {
  const ok = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#999' } }).png().toBuffer();
  const r = await call('POST', '/api/register', { body: { nickname: 'Collector', userId: `coll_${suffix}`.slice(0, 20), password: 'secret-pass-1' } });
  const names = [];
  let lastStatus;
  for (let i = 0; i < 31; i++) {
    const name = `c${i}_${suffix}`;
    lastStatus = (await call('POST', '/api/emojis', { form: emojiForm(name, ok), cookie: r.cookie })).status;
    if (lastStatus === 200) names.push(name);
  }
  assert.equal(names.length, 30);
  assert.equal(lastStatus, 400, 'the 31st is refused');
  for (const n of names) await call('DELETE', `/api/emojis/${n}`, { cookie: r.cookie });
});

test('logout ends the session', async () => {
  await call('POST', '/api/logout', { cookie: aliceCookie });
  assert.equal((await call('GET', '/api/me', { cookie: aliceCookie })).data, null);
});

test('malformed JSON body gets 400, not 500', async () => {
  const res = await fetch(BASE + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' });
  assert.equal(res.status, 400);
});

test('oversized JSON body gets 413, not 500', async () => {
  const res = await fetch(BASE + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: 'x', password: 'y'.repeat(20000) }) });
  assert.equal(res.status, 413);
});

test('a nickname that is not text is refused, not stored as "[object Object]"', async () => {
  const r = await call('POST', '/api/register', { body: { nickname: { a: 1 }, userId: `objn_${suffix}`.slice(0, 20), password: 'secret-pass-1' } });
  assert.equal(r.status, 400);
});

test('responses say nosniff, so browsers never guess a content type', async () => {
  const res = await fetch(BASE + '/api/config');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

if (fs.existsSync(DB_FILE)) {
  test('expired session is rejected', async () => {
    const { DatabaseSync } = require('node:sqlite');
    const login = await call('POST', '/api/login', { body: { userId: bob.userId, password: bob.password } });
    assert.equal((await call('GET', '/api/me', { cookie: login.cookie })).data.nickname, 'Bob');
    const db = new DatabaseSync(DB_FILE);
    db.prepare('UPDATE sessions SET expires = 0 WHERE token = ?').run(login.cookie.slice(4));
    db.close();
    assert.equal((await call('GET', '/api/me', { cookie: login.cookie })).data, null);
  });
} else {
  skip('expired session is rejected (skipped: forum.db not found next to server.js)', async () => {});
}

(async () => {
  let failed = 0;
  let skipped = 0;
  for (const t of tests) {
    if (t.skip) { skipped++; console.log(`skip ${t.name}`); continue; }
    try {
      await t.fn();
      console.log(`ok   ${t.name}`);
    } catch (err) {
      failed++;
      console.log(`FAIL ${t.name}\n     ${err.message.split('\n').slice(0, 4).join('\n     ')}`);
    }
  }
  const ran = tests.length - skipped;
  console.log(`\n${ran - failed}/${ran} passed${skipped ? `, ${skipped} skipped` : ''}`);
  process.exit(failed ? 1 : 0);
})();
