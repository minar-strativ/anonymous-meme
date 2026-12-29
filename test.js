// End-to-end check against a running server: `npm start` in one terminal, `npm test` in another.
// Creates its own uniquely named users, so it can be re-run safely.
const assert = require('node:assert/strict');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const suffix = Math.random().toString(36).slice(2, 8);
// 1x1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

async function call(method, path, { body, cookie, form } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  let payload;
  if (form) payload = form;
  else if (body) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(BASE + path, { method, headers, body: payload });
  const sid = (res.headers.get('set-cookie') || '').match(/sid=([a-f0-9]{64})/);
  const data = await res.json().catch(() => null);
  return { status: res.status, data, cookie: sid ? `sid=${sid[1]}` : null };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const alice = { nickname: 'Alice', userId: `alice_${suffix}`, password: 'secret1' };
const bob = { nickname: 'Bob', userId: `bob_${suffix}`, password: 'secret2' };
let aliceCookie, bobCookie, memeId;

test('register creates accounts and logs in', async () => {
  const a = await call('POST', '/api/register', { body: alice });
  assert.equal(a.status, 200);
  assert.equal(a.data.nickname, 'Alice');
  assert.ok(a.cookie, 'session cookie set');
  aliceCookie = a.cookie;
  const b = await call('POST', '/api/register', { body: bob });
  assert.equal(b.status, 200);
  bobCookie = b.cookie;
});

test('register rejects duplicate user id, short password, bad user id', async () => {
  assert.equal((await call('POST', '/api/register', { body: alice })).status, 409);
  assert.equal((await call('POST', '/api/register', { body: { ...alice, userId: 'x' + suffix, password: '123' } })).status, 400);
  assert.equal((await call('POST', '/api/register', { body: { ...alice, userId: 'has space' } })).status, 400);
});

test('login works with right password, fails with wrong one', async () => {
  const ok = await call('POST', '/api/login', { body: { userId: alice.userId, password: alice.password } });
  assert.equal(ok.status, 200);
  assert.equal((await call('POST', '/api/login', { body: { userId: alice.userId, password: 'nope123' } })).status, 401);
});

test('login response and feed never leak user id', async () => {
  const feed = await call('GET', '/api/memes');
  assert.equal(feed.status, 200);
  assert.ok(!JSON.stringify(feed.data).includes(alice.userId));
  const me = await call('GET', '/api/me', { cookie: aliceCookie });
  assert.equal(me.data.nickname, 'Alice');
  assert.equal(me.data.userId, undefined);
});

test('guests cannot post, react or comment', async () => {
  const form = new FormData();
  form.append('image', new Blob([PNG], { type: 'image/png' }), 'a.png');
  assert.equal((await call('POST', '/api/memes', { form })).status, 401);
  assert.equal((await call('PUT', '/api/memes/1/react', { body: { emoji: '😂' } })).status, 401);
  assert.equal((await call('POST', '/api/memes/1/comments', { body: { body: 'hi' } })).status, 401);
});

test('post meme: image accepted, non-image rejected', async () => {
  const good = new FormData();
  good.append('image', new Blob([PNG], { type: 'image/png' }), 'a.png');
  good.append('caption', 'first!');
  const r = await call('POST', '/api/memes', { form: good, cookie: aliceCookie });
  assert.equal(r.status, 200);
  memeId = r.data.id;

  const bad = new FormData();
  bad.append('image', new Blob(['<script>x</script>'], { type: 'text/html' }), 'x.html');
  assert.equal((await call('POST', '/api/memes', { form: bad, cookie: aliceCookie })).status, 400);
});

test('post meme: over 5 MB rejected', async () => {
  const big = new FormData();
  big.append('image', new Blob([Buffer.alloc(5 * 1024 * 1024 + 1)], { type: 'image/png' }), 'big.png');
  assert.equal((await call('POST', '/api/memes', { form: big, cookie: aliceCookie })).status, 400);
});

test('feed shows the meme with nickname and empty reactions', async () => {
  const feed = await call('GET', '/api/memes');
  const m = feed.data.find((x) => x.id === memeId);
  assert.ok(m, 'meme in feed');
  assert.equal(m.nickname, 'Alice');
  assert.equal(m.caption, 'first!');
  assert.deepEqual(m.reactions, {});
  assert.equal(m.mine, null);
});

test('reactions: add, switch, toggle off', async () => {
  const react = (cookie, emoji) => call('PUT', `/api/memes/${memeId}/react`, { body: { emoji }, cookie });
  const count = async (cookie) => (await call('GET', '/api/memes', { cookie })).data.find((x) => x.id === memeId);

  assert.equal((await react(bobCookie, '😂')).status, 200);
  let m = await count(bobCookie);
  assert.equal(m.reactions['😂'], 1);
  assert.equal(m.mine, '😂');

  await react(bobCookie, '👍');
  m = await count(bobCookie);
  assert.equal(m.reactions['😂'] || 0, 0);
  assert.equal(m.reactions['👍'], 1);

  await react(bobCookie, '👍');
  m = await count(bobCookie);
  assert.equal(m.reactions['👍'] || 0, 0);
  assert.equal(m.mine, null);
});

test('reactions: unknown emoji rejected, missing meme 404', async () => {
  assert.equal((await call('PUT', `/api/memes/${memeId}/react`, { body: { emoji: '🤖' }, cookie: bobCookie })).status, 400);
  assert.equal((await call('PUT', '/api/memes/999999999/react', { body: { emoji: '😂' }, cookie: bobCookie })).status, 404);
});

test('comments: post, list, empty rejected', async () => {
  const c = await call('POST', `/api/memes/${memeId}/comments`, { body: { body: 'lol ' + suffix }, cookie: bobCookie });
  assert.equal(c.status, 200);
  const list = await call('GET', `/api/memes/${memeId}/comments`);
  assert.equal(list.data.length, 1);
  assert.equal(list.data[0].nickname, 'Bob');
  assert.equal(list.data[0].body, 'lol ' + suffix);
  assert.equal((await call('POST', `/api/memes/${memeId}/comments`, { body: { body: '   ' }, cookie: bobCookie })).status, 400);
});

test('logout ends the session', async () => {
  await call('POST', '/api/logout', { cookie: aliceCookie });
  const me = await call('GET', '/api/me', { cookie: aliceCookie });
  assert.equal(me.data, null);
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`ok   ${t.name}`);
    } catch (err) {
      failed++;
      console.log(`FAIL ${t.name}\n     ${err.message.split('\n').slice(0, 4).join('\n     ')}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
