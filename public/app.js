const $ = (sel) => document.querySelector(sel);
// Loaded from /api/config at startup, so the server's list is the only one.
let EMOJIS = [];
// Mentions look like @nickname#tag. Nicknames can't contain '#', so that pattern is unambiguous.
// Tokens inside text: an @mention or a :custom_emoji: shortcode.
const TOKEN = /(@[^\s#@]{1,30}#[0-9a-f]{4}|:[a-z0-9_]{2,24}:)/;
let me = null;
// nickname#tag keeps two people with the same nickname apart
const who = (u) => `${u.nickname}#${u.tag}`;
let authMode = 'login';
// open: ids of memes whose comment panel the user opened. Kept so a feed reload (react, login, paging) doesn't close them.
// by: one author as nickname#tag, set by clicking an author. Sent to the server with the feed request.
// activeThread: id of the root comment shown in the thread panel (kept across reloads); activeMeme: its post.
const state = { sort: 'new', page: 1, pages: 1, open: new Set(), activeThread: null, activeMeme: null, by: '' };

// Tiny DOM helper. Text always goes through textContent, so user input can't inject HTML.
// Keys with a dash (aria-label, data-x) are set as attributes; the rest as properties.
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.includes('-') || k === 'role') node.setAttribute(k, v);
    else node[k] = v;
  }
  node.append(...children);
  return node;
}

// "5m ago" reads faster than a full date; the full date stays in the title.
function ago(ts) {
  const m = Math.floor(Math.max(0, Date.now() - new Date(ts)) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  if (m < 1440) return `${Math.floor(m / 60)}h ago`;
  if (m < 10080) return `${Math.floor(m / 1440)}d ago`;
  const d = new Date(ts);
  const opts = { month: 'short', day: 'numeric' };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString(undefined, opts);
}
const timeNode = (ts, className = 'time', tag = 'span') => el(tag, { className, textContent: ago(ts), title: new Date(ts).toLocaleString() });
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// In-app confirm (replaces window.confirm). Resolves true only on the confirm button; Escape or Cancel resolve false.
function confirmAction(message, confirmLabel = 'Delete') {
  const dlg = $('#confirm-dialog');
  const opener = document.activeElement;
  $('#confirm-msg').textContent = message;
  $('#confirm-ok').textContent = confirmLabel;
  return new Promise((resolve) => {
    dlg.returnValue = '';
    dlg.addEventListener('close', () => {
      if (opener && opener.isConnected) opener.focus();
      resolve(dlg.returnValue === 'ok');
    }, { once: true });
    dlg.showModal();
    $('#confirm-cancel').focus();
  });
}

// Errors show in a live region instead of a blocking alert(), so the page stays usable.
let toastTimer;
const hideToast = () => { $('#toast').hidden = true; };
function armToast() {
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, 6000);
}
function showToast(msg, kind) {
  const t = $('#toast');
  const close = el('button', { type: 'button', className: 'toast-close', textContent: '✕', 'aria-label': 'Dismiss message', onclick: hideToast });
  t.replaceChildren(el('span', { className: 'toast-msg', textContent: msg }), close);
  t.className = `toast ${kind}`;
  t.hidden = false;
  armToast();
}
// Hover or focus inside the toast pauses the auto-hide; leaving restarts it.
const toastEl = $('#toast');
const pauseToast = () => clearTimeout(toastTimer);
toastEl.addEventListener('mouseenter', pauseToast);
toastEl.addEventListener('focusin', pauseToast);
toastEl.addEventListener('mouseleave', () => { if (!toastEl.contains(document.activeElement)) armToast(); });
toastEl.addEventListener('focusout', () => { if (!toastEl.matches(':hover')) armToast(); });
const showError = (msg) => showToast(msg, 'error');
// Success feedback, so a post, comment or delete is confirmed instead of silent.
const notify = (msg) => showToast(msg, 'ok');
const MAX_UPLOAD = 5 * 1024 * 1024;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
const VIDEO_TYPES = ['video/mp4', 'video/webm'];
const MAX_VIDEO_UPLOAD = 25 * 1024 * 1024;
// The largest file this form accepts for a file's type. The server checks the same limits.
const fileLimit = (f) => (f.type.startsWith('video/') ? MAX_VIDEO_UPLOAD : MAX_UPLOAD);
const limitText = (f) => (f.type.startsWith('video/') ? '25 MB' : '5 MB');

// Upload with progress. fetch() can't report upload progress, so this uses XMLHttpRequest.
function uploadWithProgress(path, form, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', path);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* non-JSON error page */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new Error(data.error || 'Upload failed'));
    };
    xhr.onerror = () => reject(new Error('Network error. Check your connection and try again.'));
    xhr.send(form);
  });
}

async function api(method, path, body) {
  const opts = { method, headers: {} };
  if (body instanceof FormData) opts.body = body;
  else if (body) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(path, opts).catch(() => { throw new Error('Network error. Check your connection and try again.'); });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Something went wrong (error ${res.status}). Try again.`);
  return data;
}

function render() {
  $('#who-name').textContent = me ? `Hi, ${who(me)}` : '';
  paintWhoAvatar();
  $('#login-btn').hidden = !!me;
  $('#register-btn').hidden = !!me;
  $('#logout-btn').hidden = !me;
  $('#upload-box').hidden = !me;
  $('#bell-wrap').hidden = !me;
  refreshNotes();
}

let authOpener = null;
function openAuth(mode) {
  authMode = mode;
  if (!$('#auth').open) authOpener = document.activeElement;
  const reg = mode === 'register';
  const nick = $('#auth-form [name=nickname]');
  $('#auth-title').textContent = reg ? 'Join privatekotha' : 'Welcome back';
  $('#auth-submit').textContent = reg ? 'Create account' : 'Log in';
  $('#auth-sub').textContent = reg ? 'Pick a nickname. You get a tag too, like Alex#4f2a.' : 'Log in to post, react and comment.';
  nick.hidden = !reg;
  nick.required = reg;
  $('#auth-form [name=password]').autocomplete = reg ? 'new-password' : 'current-password';
  $('#auth-switch').textContent = reg ? 'Already have an account? Log in' : 'New here? Sign up';
  $('#auth-err').textContent = '';
  $('#auth').showModal();
}

// ---- emojis: the defaults, plus custom images people add (written :name: in text) ----
let CUSTOM = {}; // name -> { url, nickname, tag, can_delete }

async function loadEmojis() {
  try {
    const data = await api('GET', '/api/emojis');
    EMOJIS = data.defaults;
    CUSTOM = Object.fromEntries(data.custom.map((e) => [e.name, e]));
  } catch {
    // keep the last list; the board still works with what it has
  }
}

// One emoji as something to show: a default is text, a custom one is its image (or its :name: if it was deleted).
function emojiNode(code) {
  const c = code.startsWith(':') ? CUSTOM[code.slice(1, -1)] : null;
  return c ? el('img', { className: 'emoji', src: c.url, alt: code, title: code }) : code;
}

// The defaults always show. A custom emoji shows once someone has used it on this post or comment.
// The last button opens the picker with every emoji on the board.
function reactionBar(counts, mine, onReact, extraClass = '', key = '') {
  const codes = [...EMOJIS, ...Object.keys(counts).filter((k) => !EMOJIS.includes(k))];
  // Empty reactions stay hidden until the post is hovered (see .zero in style.css). Touch screens have no hover, so they always show.
  const buttons = codes.map((e) => el('button', {
    className: mine === e ? 'on' : (counts[e] ? '' : 'zero'),
    disabled: !me,
    title: me ? (e.startsWith(':') ? e : '') : 'Log in to react',
    'aria-label': `React with ${e}`,
    'aria-pressed': String(mine === e),
    'data-key': key ? `${key}:${e}` : '',
    onclick: async (ev) => {
      // Locked while the request runs, so a double click can't toggle the reaction twice.
      const b = ev.currentTarget;
      b.disabled = true;
      try { await onReact(e); } finally { b.disabled = !me; }
    },
  }, emojiNode(e), counts[e] ? ` ${counts[e]}` : ''));
  const more = el('button', { className: 'more-emoji', title: 'More emojis', 'aria-label': 'More emojis', 'aria-haspopup': 'dialog' },
    '☺', el('span', { className: 'plus', textContent: '+' }));
  more.onclick = () => openPicker(more, (code) => (me ? onReact(code) : showError('Log in to react')));
  return el('div', { className: `reacts ${extraClass}`.trim() }, ...buttons, more);
}

function insertAtCursor(input, text) {
  if (input.maxLength > 0 && input.value.length + text.length > input.maxLength) return;
  const start = input.selectionStart ?? input.value.length;
  input.setRangeText(text, start, input.selectionEnd ?? start, 'end');
  input.focus();
}

// ---- emoji picker: every emoji on the board, plus a form to add your own ----
let picker = null;
let pickerAnchor = null;
let pickerPick = null;

function closePicker() {
  // If focus was inside the picker, give it back to the button that opened it.
  const back = picker && picker.contains(document.activeElement) && pickerAnchor.isConnected ? pickerAnchor : null;
  if (picker) picker.remove();
  if (back) back.focus();
  picker = null;
  pickerAnchor = null;
  pickerPick = null;
}

function placePicker() {
  if (!picker || !pickerAnchor.isConnected) return;
  const a = pickerAnchor.getBoundingClientRect();
  const w = Math.min(340, window.innerWidth - 16);
  picker.style.width = `${w}px`;
  picker.style.left = `${Math.max(8, Math.min(a.left, window.innerWidth - w - 8))}px`;
  const h = picker.offsetHeight;
  const below = a.bottom + 6;
  picker.style.top = `${below + h > window.innerHeight - 8 ? Math.max(8, a.top - h - 6) : below}px`;
}

async function openPicker(anchor, onPick) {
  if (picker && pickerAnchor === anchor) return closePicker();
  closePicker();
  pickerAnchor = anchor;
  pickerPick = onPick;
  picker = el('div', { className: 'emoji-picker', role: 'dialog', 'aria-label': 'Emoji picker', tabIndex: -1 });
  anchor.after(picker);
  await Promise.all([loadEmojis(), loadEmojiCats()]); // fresh list, so emojis added a minute ago are there
  if (!picker || pickerAnchor !== anchor) return; // closed or replaced while loading
  paintPicker();
  placePicker();
  // On phones, focusing the search box would pop the keyboard over the sheet.
  const s = picker.querySelector('.picker-search');
  if (s && !window.matchMedia('(pointer: coarse)').matches) s.focus(); else picker.focus();
}

function paintPicker() {
  const pick = (code) => { const f = pickerPick; closePicker(); f(code); };
  paintSlackPicker(pick);
}

// ---- Slack-style picker: search, category tabs, one scrolling grid, a preview footer ----
let EMOJI_CATS = null; // [{ id, name, icon, emojis: [{ e, n }] }]
let pickerAddOpen = false;

async function loadEmojiCats() {
  if (EMOJI_CATS) return;
  try {
    const cfg = await api('GET', '/api/config');
    if (Array.isArray(cfg.emojiData) && cfg.emojiData.length) EMOJI_CATS = cfg.emojiData;
  } catch { /* fall through */ }
  if (!EMOJI_CATS) {
    try { EMOJI_CATS = (await (await fetch('/emoji-data.json')).json()).categories; } catch { /* fall through */ }
  }
  if (!EMOJI_CATS) EMOJI_CATS = [{ id: 'default', name: 'Emojis', icon: '😀', emojis: EMOJIS.map((e) => ({ e, n: e })) }];
}

function recentEmojis() {
  try { return JSON.parse(localStorage.getItem('recentEmojis') || '[]').filter((c) => !c.startsWith(':') || CUSTOM[c.slice(1, -1)]).slice(0, 12); } catch { return []; }
}
function rememberEmoji(code) {
  try { localStorage.setItem('recentEmojis', JSON.stringify([code, ...recentEmojis().filter((c) => c !== code)].slice(0, 12))); } catch { /* storage off */ }
}

function paintSlackPicker(pick) {
  const cats = EMOJI_CATS || [];
  const names = {}; // code -> name, for the recent row and the preview
  cats.forEach((c) => c.emojis.forEach((x) => { names[x.e] = x.n; }));
  const preview = el('div', { className: 'picker-preview' });
  const setPreview = (code, label) => {
    if (!code) { preview.replaceChildren(el('span', { className: 'pp-hint', textContent: 'Pick an emoji' })); return; }
    preview.replaceChildren(el('span', { className: 'pp-big' }, emojiNode(code)), el('span', { className: 'pp-name', textContent: label }));
  };
  setPreview();
  const tile = (code, label, cls = 'emo') => el('button', {
    type: 'button', className: cls, title: label, 'aria-label': label, 'data-code': code, tabIndex: -1,
    onclick: () => { rememberEmoji(code); pick(code); },
  }, emojiNode(code));
  const customTile = ([name, c]) => {
    const wrap = el('span', { className: 'emo-wrap' }, tile(`:${name}:`, `:${name}: by ${who(c)}`));
    if (c.can_delete) wrap.append(el('button', { type: 'button', className: 'emo-del', textContent: '✕', 'aria-label': `Delete :${name}:`, title: 'Delete this emoji', onclick: () => removeEmoji(name) }));
    return wrap;
  };
  const section = (id, title, tiles) => el('section', { className: 'emo-sec', 'data-cat': id },
    el('h4', { className: 'emo-cat', textContent: title }), el('div', { className: 'emo-tiles' }, ...tiles));
  const customEntries = Object.entries(CUSTOM);
  const grid = el('div', { className: 'emo-grid' });
  const tabs = el('div', { className: 'picker-tabs', role: 'tablist', 'aria-label': 'Emoji categories' });
  const search = el('input', { type: 'search', className: 'picker-search', placeholder: 'Search emoji', 'aria-label': 'Search emoji', autocomplete: 'off' });

  const fillGrid = () => {
    const q = search.value.trim().toLowerCase().replace(/^:|:$/g, '');
    tabs.hidden = !!q;
    if (q) {
      const hits = customEntries.filter(([n]) => n.toLowerCase().includes(q)).map(customTile);
      cats.forEach((c) => c.emojis.forEach((x) => { if (x.e === q || x.n.includes(q)) hits.push(tile(x.e, x.n)); }));
      grid.replaceChildren(hits.length ? el('div', { className: 'emo-tiles' }, ...hits) : el('p', { className: 'picker-hint pad', textContent: 'No emoji match' }));
    } else {
      const rec = recentEmojis();
      grid.replaceChildren(
        ...(rec.length ? [section('recent', 'Recent', rec.map((c) => tile(c, c.startsWith(':') ? `:${c.slice(1, -1)}:` : (names[c] || c), 'emo-recent')))] : []),
        ...(customEntries.length ? [section('custom', 'Custom', customEntries.map(customTile))] : []),
        ...cats.map((c) => section(c.id, c.name, c.emojis.map((x) => tile(x.e, x.n)))),
      );
    }
    grid.scrollTop = 0;
    const first = grid.querySelector('.emo, .emo-recent');
    if (first) first.tabIndex = 0;
    markTab();
  };

  const tabDefs = () => [...(customEntries.length ? [{ id: 'custom', name: 'Custom', icon: '☺' }] : []), ...cats];
  const markTab = () => {
    let cur = null;
    for (const s of grid.querySelectorAll('.emo-sec')) { if (s.offsetTop - grid.offsetTop <= grid.scrollTop + 8) cur = s.dataset.cat; }
    const first = tabDefs()[0];
    cur = cur === 'recent' || !cur ? (first && first.id) : cur;
    tabs.querySelectorAll('[role=tab]').forEach((t) => { t.setAttribute('aria-selected', String(t.dataset.cat === cur)); });
  };
  tabs.replaceChildren(...tabDefs().map((c) => el('button', {
    type: 'button', role: 'tab', className: 'picker-tab', title: c.name, 'aria-label': c.name, 'data-cat': c.id, 'aria-selected': 'false',
    onclick: () => {
      const s = grid.querySelector(`.emo-sec[data-cat="${c.id}"]`);
      if (s) grid.scrollTop = s.offsetTop - grid.offsetTop;
    },
  }, c.icon)));
  grid.addEventListener('scroll', markTab, { passive: true });
  search.addEventListener('input', fillGrid);

  // Hover or focus a tile to preview it. Only one tile is a tab stop; arrows move between the rest.
  let rov = null;
  const tileOf = (t) => t.closest('.emo, .emo-recent');
  const preshow = (t) => { const x = tileOf(t); if (x) setPreview(x.dataset.code, x.getAttribute('aria-label').replace(/ by .*$/, '')); };
  grid.addEventListener('mouseover', (e) => preshow(e.target));
  grid.addEventListener('mouseleave', () => setPreview());
  grid.addEventListener('focusin', (e) => {
    const x = tileOf(e.target);
    if (!x) return;
    if (rov && rov !== x) rov.tabIndex = -1;
    x.tabIndex = 0; rov = x;
    preshow(x);
  });
  const move = (from, key) => {
    const all = [...grid.querySelectorAll('.emo, .emo-recent')];
    const i = all.indexOf(from);
    if (key === 'ArrowLeft') return all[i - 1];
    if (key === 'ArrowRight') return all[i + 1];
    const r = from.getBoundingClientRect();
    const dir = key === 'ArrowDown' ? 1 : -1;
    let best = null; let bestRow = Infinity; let bestDx = Infinity;
    for (const t of all) {
      const b = t.getBoundingClientRect();
      const dy = (b.top - r.top) * dir;
      if (dy < 6) continue;
      const dx = Math.abs(b.left - r.left);
      if (dy < bestRow - 2 || (Math.abs(dy - bestRow) <= 2 && dx < bestDx)) { best = t; bestRow = dy; bestDx = dx; }
    }
    return best;
  };
  picker.onkeydown = (e) => {
    if (!e.key.startsWith('Arrow')) return;
    const t = tileOf(document.activeElement);
    if (t) {
      const next = move(t, e.key);
      if (next) { e.preventDefault(); next.focus(); next.scrollIntoView({ block: 'nearest' }); }
    } else if (document.activeElement === search && e.key === 'ArrowDown') {
      const f = grid.querySelector('.emo, .emo-recent');
      if (f) { e.preventDefault(); f.focus(); }
    }
  };

  const add = el('details', { className: 'picker-add' },
    el('summary', { textContent: 'Add your own' }),
    me ? emojiUploadForm() : el('p', { className: 'picker-hint', textContent: 'Log in to add your own emoji.' }));
  add.open = pickerAddOpen;
  add.addEventListener('toggle', () => { pickerAddOpen = add.open; placePicker(); });

  picker.replaceChildren(
    el('div', { className: 'picker-head' }, search,
      el('button', { type: 'button', className: 'attach-clear', textContent: '✕', 'aria-label': 'Close emoji picker', onclick: closePicker })),
    tabs, grid, el('div', { className: 'picker-foot' }, preview), add,
  );
  fillGrid();
}

function emojiUploadForm() {
  const nameInput = el('input', { type: 'text', placeholder: 'name, e.g. party_parrot', maxLength: 24, autocomplete: 'off', 'aria-label': 'Emoji name' });
  // The file input sits inside the label, so the browser opens the file dialog itself. A script calling click() on a
  // display:none input is blocked by some browsers.
  const file = el('input', { type: 'file', accept: 'image/jpeg,image/png,image/gif,image/webp', className: 'file-hidden' });
  const chooseText = el('span', { textContent: 'Choose image' });
  const choose = el('label', { className: 'btn ghost choose' }, chooseText, file);
  file.onchange = () => { chooseText.textContent = file.files[0] ? file.files[0].name : 'Choose image'; };
  const add = el('button', { type: 'submit', className: 'btn primary', textContent: 'Add' });
  const msg = el('p', { className: 'picker-msg', role: 'status', textContent: 'jpg, png, gif or webp, up to 512 KB. Shown at up to 128 px.' });
  const form = el('form', { className: 'picker-form' }, nameInput, choose, add, msg);
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!nameInput.value.trim()) { msg.textContent = 'Type a name for the emoji first.'; nameInput.focus(); return; }
    if (!file.files[0]) { msg.textContent = 'Choose an image first.'; return; }
    const body = new FormData();
    body.append('name', nameInput.value);
    body.append('image', file.files[0]);
    add.disabled = true;
    add.textContent = 'Adding…';
    try {
      const r = await api('POST', '/api/emojis', body);
      await loadEmojis();
      if (picker) {
        paintPicker();
        picker.querySelector('.picker-msg').textContent = `Added :${r.name}:. Click it to use it.`;
        placePicker();
      }
    } catch (err) {
      msg.textContent = err.message;
      add.disabled = false;
      add.textContent = 'Add';
    }
  };
  return form;
}

async function removeEmoji(name) {
  if (!await confirmAction(`Delete :${name}: for everyone? Every reaction that uses it is removed too. This cannot be undone.`, 'Delete emoji')) return;
  try {
    await api('DELETE', `/api/emojis/${name}`);
    await loadEmojis();
    if (picker) { paintPicker(); placePicker(); }
    await loadFeed();
  } catch (err) {
    showError(err.message);
  }
}

document.addEventListener('click', (e) => {
  if (picker && !picker.contains(e.target) && !pickerAnchor.contains(e.target)) closePicker();
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !picker) return;
  closePicker();
});
window.addEventListener('scroll', placePicker, { passive: true });
window.addEventListener('resize', placePicker);

// The post box has its own emoji button for the caption.
$('#caption-emoji').onclick = (e) => {
  const input = $('#upload input[name=caption]');
  openPicker(e.currentTarget, (code) => insertAtCursor(input, code.startsWith(':') ? `${code} ` : code));
};

function renderMeme(m) {
  const reactBar = reactionBar(m.reactions, m.mine, (e) => react(m.id, e), '', `m${m.id}`);

  const toggle = el('button', {
    className: 'comment-toggle',
    textContent: `💬 ${plural(m.comment_count, 'comment')}`,
    'aria-haspopup': 'dialog',
    onclick: () => openPostThread(m.id, toggle),
  });

  return el('article', { className: 'meme', 'data-id': String(m.id) },
    el('div', { className: 'meme-head' }, avatar(m), el('div', { className: 'who-line' }, authorLink(m), timeNode(m.created), modButton(m))),
    m.caption ? el('h3', { className: 'caption' }, ...bodyNodes(m.caption)) : '',
    m.file && m.file.endsWith('.mp4')
      ? el('video', { className: 'meme-video', src: m.file, controls: true, playsInline: true, preload: 'metadata', 'aria-label': m.caption || 'Video posted without a title' })
      : m.file ? mediaImg(m.file, m.caption || 'Meme posted without a title', '', m.caption || 'image') : '',
    el('div', { className: 'actions' }, reactBar, toggle, m.can_delete ? deleteButton(() => removeMeme(m.id), 'post') : ''),
  );
}

// Splits text into plain text, highlighted @mentions and custom emoji images. Odd indexes from split() are the tokens.
// A :name: that is not a known emoji stays as plain text.
function bodyNodes(text) {
  return text.split(TOKEN).map((part, i) => {
    if (i % 2 === 0) return part;
    if (part.startsWith('@')) return el('span', { className: 'mention', textContent: part });
    return CUSTOM[part.slice(1, -1)] ? emojiNode(part) : part;
  });
}

async function postComment(text, parentId, ctx, file = null, gif = null) {
  if (!text.trim() && !file && !gif) { showError('Write something or add an image or GIF before sending.'); return; }
  const form = new FormData();
  form.append('body', text);
  if (parentId !== null) form.append('parentId', String(parentId));
  if (file) form.append('image', file);
  else if (gif) form.append('gifUrl', gif.url);
  try {
    await api('POST', `/api/memes/${ctx.memeId}/comments`, form);
    notify(parentId === null ? 'Comment posted' : 'Reply posted');
    // A new top-level comment is the newest, so show the last page; a reply stays on the page it belongs to.
    await ctx.reload(parentId === null ? Number.MAX_SAFE_INTEGER : undefined);
  } catch (err) {
    showError(err.message);
  }
}

// Text box, image attach button and Send. Used for new comments and for replies.
// GIF search panel: the same Giphy search as the post form. onPick receives the chosen GIF.
function gifSearch(onPick) {
  const q = el('input', { type: 'search', maxLength: 60, placeholder: 'Search Giphy', 'aria-label': 'Search GIFs', autocomplete: 'off' });
  const msg = el('p', { className: 'gif-msg', role: 'status' });
  const grid = el('div', { className: 'gif-grid' });
  async function search(text) {
    const term = text.trim();
    grid.replaceChildren();
    if (!term) { msg.textContent = 'Type a search, then press Enter.'; return; }
    msg.textContent = 'Searching…';
    try {
      const { gifs } = await api('GET', `/api/gifs?q=${encodeURIComponent(term)}`);
      msg.textContent = gifs.length ? '' : 'No GIFs found. Try other words.';
      grid.replaceChildren(...gifs.map((g) => el('button', {
        type: 'button', className: 'gif-tile', 'aria-label': `Use GIF: ${g.title || 'untitled'}`,
        onclick: () => onPick(g),
      }, el('img', { src: g.preview, alt: '', loading: 'lazy' }))));
    } catch (err) {
      msg.textContent = err.message;
    }
  }
  // Search on Enter only: each search is a Giphy request, and the free tier has a limit.
  q.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); search(q.value); } };
  const panel = el('div', { className: 'gif-panel', hidden: true },
    el('label', { className: 'gif-search' }, 'Search GIFs', q), msg, grid);
  return { panel, focus: () => q.focus() };
}

// Text box, emoji, image or GIF attach, and Send. Used for new comments and for replies.
function composer(placeholder, onSend, disabled = !me) {
  const input = el('input', { type: 'text', placeholder, maxLength: 500, disabled, autocomplete: 'off', 'aria-label': placeholder });
  // The input lives inside the label, so the browser opens the file dialog itself (no script click needed).
  const file = el('input', { type: 'file', accept: 'image/jpeg,image/png,image/gif,image/webp', className: 'file-hidden', disabled });
  const picked = el('span', { className: 'attach-name' });
  const emojiBtn = el('button', { type: 'button', className: 'btn ghost attach', textContent: '☺', title: 'Insert an emoji', 'aria-label': 'Insert emoji', disabled });
  emojiBtn.onclick = () => openPicker(emojiBtn, (code) => insertAtCursor(input, code.startsWith(':') ? `${code} ` : code));
  const attachText = el('span', { textContent: 'Add image' });
  const attach = el('label', { className: `btn ghost attach choose${disabled ? ' is-disabled' : ''}`, title: 'Add an image to your comment (jpg, png, gif or webp, max 5 MB)' }, attachText, file);
  let gif = null; // a GIF picked from search; a picked file replaces it
  const gifBtn = el('button', { type: 'button', className: 'btn ghost attach', textContent: 'GIF', title: 'Add a GIF', 'aria-label': 'Add a GIF', 'aria-expanded': 'false', disabled });
  const gifPanel = gifSearch((g) => {
    gif = g;
    file.value = '';
    paintPicked();
    gifPanel.panel.hidden = true;
    gifBtn.setAttribute('aria-expanded', 'false');
  });
  gifBtn.onclick = () => {
    gifPanel.panel.hidden = !gifPanel.panel.hidden;
    gifBtn.setAttribute('aria-expanded', String(!gifPanel.panel.hidden));
    if (!gifPanel.panel.hidden) gifPanel.focus();
  };
  // The attachment gets its own row under the input, so the preview has room for a readable title.
  const attached = el('div', { className: 'comment-attached', hidden: true });
  const clear = el('button', { className: 'attach-clear', textContent: '✕', 'aria-label': 'Remove attachment', hidden: true,
    onclick: () => { gif = null; file.value = ''; paintPicked(); } });
  function paintPicked() {
    if (picked.thumbUrl) URL.revokeObjectURL(picked.thumbUrl);
    const f = file.files[0];
    if (f) gif = null;
    picked.thumbUrl = f ? URL.createObjectURL(f) : '';
    if (f) picked.replaceChildren(el('img', { className: 'thumb', src: picked.thumbUrl, alt: '' }), f.name);
    else if (gif) picked.replaceChildren(el('img', { className: 'thumb', src: gif.preview, alt: '' }), `GIF: ${gif.title || 'untitled'}`);
    else picked.replaceChildren();
    clear.hidden = !(f || gif);
    attached.hidden = !(f || gif);
    attached.replaceChildren(picked, clear);
    attachText.textContent = f ? 'Change image' : 'Add image';
  }
  file.onchange = paintPicked;
  // Locked while sending, so a double click or Enter can't post the comment twice.
  const send = el('button', { className: 'btn primary', textContent: 'Send', disabled, onclick: async () => {
    send.disabled = true;
    try { await onSend(input.value, file.files[0] ?? null, gif); } finally { send.disabled = disabled; }
  } });
  // Enter sends too, except while an input method (IME) is still composing a character.
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); if (!send.disabled) send.click(); } });
  return el('div', { className: 'comment-composer' },
    el('div', { className: 'comment-form' }, input, emojiBtn, attach, gifBtn, send),
    attached,
    gifPanel.panel);
}

let pendingFocus = null;
function refocus() {
  if (!pendingFocus) return;
  const b = document.querySelector(`[data-key="${CSS.escape(pendingFocus)}"]`);
  pendingFocus = null;
  if (b) b.focus({ preventScroll: true });
}

async function reactComment(id, emoji, ctx) {
  pendingFocus = `c${id}:${emoji}`;
  try {
    await api('PUT', `/api/comments/${id}/react`, { emoji });
    await ctx.reload();
    refocus();
  } catch (err) {
    pendingFocus = null;
    showError(err.message);
  }
}

// One comment, plus a thread summary under it. In the thread panel (opts.root) the root has no Reply button or summary.
function commentNode(c, replies, ctx, opts = {}) {
  const root = c.parent_id ?? c.id;
  const replyBtn = opts.root ? '' : el('button', {
    className: 'comment-toggle',
    textContent: '↩ Reply',
    disabled: !me,
    'aria-label': `Reply to ${who(c)}`,
    title: me ? '' : 'Log in to reply',
    onclick: (e) => openThread(root, ctx, e.currentTarget, `@${who(c)} `),
  });
  const reacts = reactionBar(c.reactions, c.mine, (e) => reactComment(c.id, e, ctx), 'small', `c${c.id}`);

  return el('div', { className: c.parent_id === null ? 'comment' : 'comment reply' },
    el('div', { className: 'c-head' }, avatar(c, 'small'), el('div', { className: 'who-line' }, authorLink(c), timeNode(c.created), modButton(c))),
    el('p', { className: 'c-body' }, ...bodyNodes(c.body)),
    c.image ? mediaImg(c.image, 'Image attached to a comment', 'c-img', 'image') : '',
    el('div', { className: 'c-actions' }, reacts, replyBtn, c.can_delete ? deleteButton(() => removeComment(c.id, ctx), 'comment') : ''),
    replies.length && !opts.root ? threadSummary(c, replies, ctx) : '',
  );
}

// Slack-style thread line under a comment: who replied, how many, and when the last reply was.
// Clicking it opens (or, when already open, closes) the thread panel.
function threadSummary(c, replies, ctx) {
  const people = [];
  for (const r of replies) if (!people.some((p) => p.tag === r.tag && p.nickname === r.nickname)) people.push(r);
  const last = Math.max(...replies.map((r) => r.created));
  const n = replies.length;
  const open = state.activeThread === c.id;
  return el('div', { className: 'thread' }, el('button', {
    className: `thread-summary${open ? ' open' : ''}`,
    'data-root': String(c.id),
    'aria-expanded': String(open),
    onclick: (e) => (state.activeThread === c.id ? closeThread() : openThread(c.id, ctx, e.currentTarget)),
  },
    el('span', { className: 'avatar-stack' }, ...people.slice(0, 3).map((p) => avatar(p, 'tiny'))),
    el('span', { className: 'thread-count', textContent: `${n} ${n === 1 ? 'reply' : 'replies'}` }),
    el('span', { className: 'thread-last', textContent: `Last reply ${ago(last)}`, title: new Date(last).toLocaleString() }),
  ));
}

// ---- thread panel ----
// The panel shows one root comment and its flat replies. `threadOpener` gets focus back on close.
let threadOpener = null;

function syncThreadButtons() {
  for (const b of document.querySelectorAll('.thread-summary')) {
    const on = b.dataset.root === String(state.activeThread);
    b.classList.toggle('open', on);
    b.setAttribute('aria-expanded', String(on));
  }
}

async function openThread(rootId, ctx, opener = null, mention = '') {
  state.activeThread = rootId;
  state.activeMeme = ctx.memeId;
  if (opener) threadOpener = opener;
  // Replies and reactions inside the thread refresh this thread, not the post-level comments view.
  const tctx = { ...ctx, reload: () => openThread(rootId, tctx) };
  ctx = tctx;
  const data = await api('GET', `/api/memes/${ctx.memeId}/comments?page=${ctx.page ?? 1}`).catch((err) => { showError(err.message); return null; });
  if (!data) return;
  renderThread(data.comments, ctx, true, mention);
}

// Called with the comments of the post's page. Skips quietly when the root is not in them.
function renderThread(comments, ctx, focus = false, mention = '') {
  const root = comments.find((c) => c.id === state.activeThread);
  if (!root) return;
  const panel = $('#thread-panel');
  const replies = comments.filter((r) => r.parent_id === root.id);
  const hadFocus = panel.contains(document.activeElement);
  const oldInput = $('#thread-composer input[type=text]');
  const draft = oldInput ? oldInput.value : '';
  const n = replies.length;
  const form = composer('Reply in thread…', (text, file, gif) => postComment(text, root.id, ctx, file, gif), !me);
  const input = form.querySelector('input[type=text]');
  input.value = draft || mention;
  $('#thread-panel h2').textContent = 'Thread';
  $('#thread-body').replaceChildren(
    commentNode(root, [], ctx, { root: true }),
    el('div', { className: 'thread-divider' }, el('span', { textContent: n ? `${n} ${n === 1 ? 'reply' : 'replies'}` : 'No replies yet' })),
    ...replies.map((r) => commentNode(r, [], ctx)),
  );
  $('#thread-composer').replaceChildren(form);
  panel.hidden = false;
  panel.classList.add('open');
  syncThreadButtons();
  if (focus || hadFocus) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
}

function closeThread() {
  state.activeThread = null;
  state.activeMeme = null;
  const panel = $('#thread-panel');
  panel.hidden = true;
  panel.classList.remove('open');
  $('#thread-body').replaceChildren();
  $('#thread-composer').replaceChildren();
  syncThreadButtons();
  if (threadOpener && threadOpener.isConnected) threadOpener.focus();
  threadOpener = null;
}

$('#thread-close').onclick = closeThread;
$('#thread-panel').addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  // A text box with text keeps Escape (the picker or the browser may use it).
  if (e.target.matches('input[type=text]') && e.target.value) return;
  e.stopPropagation();
  closeThread();
});

// The comment count opens every comment on the post in the right-hand panel, with a composer at the bottom.
async function openPostThread(memeId, opener = null) {
  state.activeThread = 'post';
  state.activeMeme = memeId;
  if (opener) threadOpener = opener;
  await renderPostThread(memeId);
}
async function renderPostThread(memeId) {
  const data = await api('GET', `/api/memes/${memeId}/comments?page=1`).catch((err) => { showError(err.message); return null; });
  if (!data || state.activeThread !== 'post' || state.activeMeme !== memeId) return;
  const ctx = { memeId, page: 1, reload: () => renderPostThread(memeId) };
  const roots = data.comments.filter((c) => c.parent_id === null);
  const panel = $('#thread-panel');
  const hadFocus = panel.contains(document.activeElement);
  $('#thread-panel h2').textContent = 'Comments';
  $('#thread-body').replaceChildren(
    el('div', { className: 'thread-divider' }, el('span', { textContent: plural(data.count, 'comment') })),
    ...(roots.length
      ? roots.map((c) => commentNode(c, data.comments.filter((r) => r.parent_id === c.id), ctx))
      : [el('p', { className: 'empty', textContent: me ? 'No comments yet. Start the conversation below.' : 'No comments yet. Log in to start the conversation.' })]),
  );
  $('#thread-composer').replaceChildren(composer(me ? 'Write a comment…' : 'Log in to comment', (text, file, gif) => postComment(text, null, ctx, file, gif), !me));
  panel.hidden = false;
  panel.classList.add('open');
  syncThreadButtons();
  if (hadFocus) $('#thread-composer input[type=text]')?.focus();
}

// 20 top-level comments per page; the server clamps an out-of-range page to the last one.

// A square avatar with the nickname's first letter. The colour comes from the tag, so one person always gets the same colour.
function avatar(u, size = '') {
  if (u.avatar) return el('span', { className: `avatar ${size}`.trim(), 'aria-hidden': 'true' }, el('img', { className: 'avatar-img', src: u.avatar, alt: '', loading: 'lazy' }));
  const av = el('span', { className: `avatar ${size}`.trim(), textContent: u.nickname.charAt(0).toUpperCase(), 'aria-hidden': 'true' });
  av.style.background = `hsl(${parseInt(u.tag, 16) % 360} 50% 42%)`;
  return av;
}

// A nickname#tag button that opens that person's posts.
function authorLink(u) {
  return el('button', { className: 'author', textContent: who(u), title: `Show posts by ${who(u)}`,
    onclick: () => { state.by = who(u); loadFeed(1); window.scrollTo({ top: 0 }); } });
}

function paintFilter() {
  const f = $('#filter');
  const parts = [];
  if (state.by) parts.push(`Posts by ${state.by}`);
  f.hidden = parts.length === 0;
  f.replaceChildren(
    el('span', { textContent: parts.join(' · ') }),
    el('button', { className: 'comment-toggle', textContent: 'Clear', onclick: () => {
      state.by = ''; loadFeed(1);
    } }),
  );
}

// Only the newest request may paint, so a slow earlier response can't overwrite a later one.
let feedSeq = 0;
async function loadFeed(page = state.page) {
  const seq = ++feedSeq;
  const feed = $('#feed');
  feed.setAttribute('aria-busy', 'true');
  // A placeholder only when there is nothing to show yet; reloads keep the old posts, so nothing flickers.
  if (!feed.children.length) feed.replaceChildren(...[1, 2, 3].map(() => el('div', { className: 'skeleton', 'aria-hidden': 'true' })));
  try {
    const params = new URLSearchParams({ sort: state.sort, page: String(page), by: state.by });
    const [data] = await Promise.all([api('GET', `/api/memes?${params}`), loadEmojis()]);
    if (seq !== feedSeq) return;
    state.page = data.page;
    state.pages = data.pages;
    feed.replaceChildren(...data.memes.map(renderMeme));
    if (!data.memes.length) {
      const filtered = state.by;
      feed.append(el('p', { className: 'empty', textContent: filtered ? 'No posts match. Try other words, or clear the filter.'
        : me ? 'No posts yet. Post the first one above.' : 'No posts yet. Sign up to post the first one.' }));
    }
    $('#page-info').textContent = `Page ${data.page} of ${data.pages}`;
    $('.pager').hidden = data.pages <= 1;
    $('#prev').disabled = data.page <= 1;
    $('#next').disabled = data.page >= data.pages;
    paintFilter();
  } catch (err) {
    if (seq !== feedSeq) return;
    showError(`Couldn't load the feed. ${err.message}`);
    if (feed.querySelector('.meme') === null) feed.replaceChildren(el('div', { className: 'empty' }, el('p', { textContent: 'The feed did not load.' }), el('button', { type: 'button', className: 'btn ghost', textContent: 'Try again', onclick: () => loadFeed() })));
  } finally {
    if (seq === feedSeq) feed.removeAttribute('aria-busy');
  }
}


// Shown only when the server says the signed-in user may delete this item (author or admin).
function deleteButton(onclick, what) {
  return el('button', { className: 'comment-toggle danger', textContent: '🗑 Delete', 'aria-label': `Delete this ${what}`, onclick });
}

async function removeMeme(id) {
  if (!await confirmAction('Delete this post, its image and all its comments for everyone? This cannot be undone.', 'Delete post')) return;
  try {
    await api('DELETE', `/api/memes/${id}`);
    state.open.delete(id);
    notify('Post deleted');
    await loadFeed();
  } catch (err) {
    showError(err.message);
  }
}

async function removeComment(id, ctx) {
  if (!await confirmAction('Delete this comment and all its replies for everyone? This cannot be undone.', 'Delete comment')) return;
  try {
    await api('DELETE', `/api/comments/${id}`);
    notify('Comment deleted');
    await ctx.reload();
  } catch (err) {
    showError(err.message);
  }
}

// Reload one post in place; fall back to the whole feed if it is not on the current page.
async function reloadMeme(id) {
  const params = new URLSearchParams({ sort: state.sort, page: String(state.page), by: state.by });
  const data = await api('GET', `/api/memes?${params}`);
  const m = data.memes.find((x) => x.id === id);
  const old = $('#feed').querySelector(`.meme[data-id="${id}"]`);
  if (!m || !old) return loadFeed();
  old.replaceWith(renderMeme(m));
}

async function react(id, emoji) {
  pendingFocus = `m${id}:${emoji}`;
  try {
    await api('PUT', `/api/memes/${id}/react`, { emoji });
    await reloadMeme(id);
    refocus();
  } catch (err) {
    pendingFocus = null;
    showError(err.message);
  }
}

// ---- theme ----
const themeBtn = $('#theme-btn');
function applyTheme(dark) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  themeBtn.innerHTML = dark ? "<svg viewBox=\"0 0 24 24\" width=\"18\" height=\"18\" aria-hidden=\"true\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\"><circle cx=\"12\" cy=\"12\" r=\"4\"/><path d=\"M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4\"/></svg>" : "<svg viewBox=\"0 0 24 24\" width=\"18\" height=\"18\" aria-hidden=\"true\"><path fill=\"currentColor\" d=\"M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z\"/></svg>";
  themeBtn.title = dark ? 'Switch to light mode' : 'Switch to dark mode';
  themeBtn.setAttribute('aria-pressed', String(dark));
}
themeBtn.onclick = () => {
  const dark = document.documentElement.dataset.theme !== 'dark';
  try { localStorage.setItem('theme', dark ? 'dark' : 'light'); } catch { /* storage blocked: theme still applies for this visit */ }
  applyTheme(dark);
};

// ---- notifications ----
// "Seen" time is kept on the server per account, so every browser shows the same unread count.
let seenTime = 0;
let notes = [];
function paintBadge() {
  const unread = notes.filter((n) => n.created > seenTime).length;
  const badge = $('#bell-count');
  badge.textContent = unread > 99 ? '99+' : unread;
  badge.hidden = unread === 0;
  $('#bell-btn').setAttribute('aria-label', unread ? `Notifications, ${unread} unread` : 'Notifications');
}

async function refreshNotes() {
  if (!me) {
    notes = [];
    seenTime = 0;
    paintBadge();
    return;
  }
  try {
    const [list, seen] = await Promise.all([
      api('GET', '/api/notifications'),
      api('GET', '/api/notifications/seen'),
    ]);
    notes = list;
    seenTime = seen.seen;
    paintBadge();
  } catch {
    // keep the last known list; the next refresh will try again
  }
}

async function markSeen() {
  try {
    seenTime = (await api('PUT', '/api/notifications/seen')).seen;
  } catch {
    // keep the old value; the badge may show again until the next successful save
  }
}

function paintPanel(seenBefore) {
  const items = notes.map((n) => el('div', { className: n.created > seenBefore ? 'note unread' : 'note' },
    el('b', { textContent: who(n) }),
    n.type === 'reply' ? ' replied to you' : ' mentioned you',
    timeNode(n.created, 'n-time', 'div'),
    el('div', { textContent: n.body.length > 120 ? `${n.body.slice(0, 120)}…` : n.body }),
  ));
  $('#bell-panel').replaceChildren(
    el('h4', { textContent: 'Notifications' }),
    ...(items.length ? items : [el('p', { className: 'bell-empty', textContent: 'No notifications yet. Replies and @mentions of you show up here.' })]),
  );
}

$('#bell-btn').onclick = async () => {
  const panel = $('#bell-panel');
  const expanded = $('#bell-btn');
  if (!panel.hidden) {
    panel.hidden = true;
    expanded.setAttribute('aria-expanded', 'false');
    return;
  }
  expanded.setAttribute('aria-expanded', 'true');
  // Show the panel at once; if nothing is cached yet, say it is loading until the list arrives.
  if (!notes.length) panel.replaceChildren(el('h4', { textContent: 'Notifications' }), el('p', { className: 'bell-empty', textContent: 'Loading…' }));
  else paintPanel(seenTime);
  if (window.innerWidth > 760) {
    const r = expanded.getBoundingClientRect();
    panel.style.left = `${r.right + 8}px`;
    panel.style.bottom = `${window.innerHeight - r.top + 8}px`;
  }
  panel.hidden = false;
  await refreshNotes();
  const seenBefore = seenTime;
  paintPanel(seenBefore);
  await markSeen();
  paintBadge();
};

document.addEventListener('click', (e) => {
  if (!$('#bell-wrap').contains(e.target)) $('#bell-panel').hidden = true;
});
// Tabbing out of the bell closes its panel. A click on the panel itself has no focus target, so it is ignored.
$('#bell-wrap').addEventListener('focusout', (e) => {
  if (e.relatedTarget && !$('#bell-wrap').contains(e.relatedTarget)) {
    $('#bell-panel').hidden = true;
    $('#bell-btn').setAttribute('aria-expanded', 'false');
  }
});
// Escape closes the notifications panel and returns focus to the bell.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || $('#bell-panel').hidden) return;
  $('#bell-panel').hidden = true;
  $('#bell-btn').setAttribute('aria-expanded', 'false');
  $('#bell-btn').focus();
});
setInterval(refreshNotes, 60000);

$('#login-btn').onclick = () => openAuth('login');
$('#register-btn').onclick = () => openAuth('register');
// Closing by Cancel, Escape or success all land here: focus goes back to the button that opened the dialog.
$('#auth').addEventListener('close', () => { if (authOpener && authOpener.isConnected && !authOpener.hidden) authOpener.focus(); authOpener = null; });
$('#auth-close').onclick = () => $('#auth').close();
$('#auth-switch').onclick = () => openAuth(authMode === 'login' ? 'register' : 'login');

$('#auth-form').onsubmit = async (e) => {
  e.preventDefault();
  const body = Object.fromEntries(new FormData(e.target));
  const go = e.target.querySelector('button.primary');
  go.disabled = true;
  $('#auth-err').textContent = '';
  try {
    me = await api('POST', `/api/${authMode}`, body);
    e.target.reset();
    $('#auth').close();
    render();
    listenForChanges();
    await loadFeed();
  } catch (err) {
    $('#auth-err').textContent = err.message;
  } finally {
    go.disabled = false;
  }
};

$('#logout-btn').onclick = async () => {
  try {
    await api('POST', '/api/logout');
  } catch (err) {
    showError(`Couldn't log out. ${err.message}`);
    return;
  }
  me = null;
  render();
  listenForChanges();
  await loadFeed();
};

let DROP_TEXT = 'Add an image or drop one here (optional, jpg, png, gif or webp, max 5 MB)';
let VIDEO_ON = false;
// The server says whether it can handle video. Only then does the form offer video files.
api('GET', '/api/config').then((cfg) => {
  VIDEO_ON = Boolean(cfg.video);
  if (!VIDEO_ON) return;
  fileInput.accept = [...IMAGE_TYPES, ...VIDEO_TYPES].join(',');
  DROP_TEXT = 'Add an image or video, or drop one here (optional, jpg, png, gif, webp, mp4 or webm; images 5 MB, videos 25 MB)';
  $('#drop-label').textContent = DROP_TEXT;
}).catch(() => {});
const fileInput = $('#upload input[type=file]');
const dropZone = $('#upload label.drop');
fileInput.onchange = (e) => {
  const f = e.target.files[0];
  if (f && pickedGif) { pickedGif = null; paintPickedGif(); } // a file replaces a GIF
  const label = $('#drop-label');
  let problem = '';
  const allowed = VIDEO_ON ? [...IMAGE_TYPES, ...VIDEO_TYPES] : IMAGE_TYPES;
  if (f && f.size > fileLimit(f)) problem = `${f.name} is over ${limitText(f)}. Choose a smaller file.`;
  else if (f && !allowed.includes(f.type)) problem = `${f.name} isn't a file this form accepts.`;
  if (problem) {
    fileInput.value = ''; // refuse it now, so Post can't send it
    label.textContent = problem;
    dropZone.classList.add('error');
    showDropPreview(null);
    return;
  }
  dropZone.classList.remove('error');
  label.textContent = f ? `Selected: ${f.name}` : DROP_TEXT;
  showDropPreview(f);
};

// 56px thumbnail with name, size and a clear button. The object URL is revoked when it is replaced or cleared.
let dropThumbUrl = '';
function showDropPreview(f) {
  if (dropThumbUrl) URL.revokeObjectURL(dropThumbUrl);
  dropThumbUrl = '';
  dropZone.querySelector('.drop-preview')?.remove();
  dropZone.classList.toggle('has-file', !!f);
  if (!f) return;
  dropThumbUrl = URL.createObjectURL(f);
  const kb = f.size < 1024 * 1024 ? `${Math.max(1, Math.round(f.size / 1024))} KB` : `${(f.size / 1048576).toFixed(1)} MB`;
  const x = el('button', { type: 'button', className: 'drop-clear', textContent: '✕', 'aria-label': 'Remove image',
    onclick: (e) => { e.preventDefault(); e.stopPropagation(); fileInput.value = ''; fileInput.onchange({ target: fileInput }); } });
  dropZone.append(el('span', { className: 'drop-preview' },
    f.type.startsWith('video/') ? el('span', { className: 'thumb video-thumb', textContent: '▶', 'aria-hidden': 'true' }) : el('img', { className: 'thumb', src: dropThumbUrl, alt: '' }),
    el('span', { className: 'drop-meta', textContent: `${f.name} · ${kb}` }), x));
}

// Drag-and-drop onto the drop zone. Dropped files go into the same file input the form reads.
for (const type of ['dragenter', 'dragover']) {
  dropZone.addEventListener(type, (e) => { e.preventDefault(); dropZone.classList.add('dragover'); });
}
for (const type of ['dragleave', 'drop']) {
  dropZone.addEventListener(type, () => dropZone.classList.remove('dragover'));
}
dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  if (!e.dataTransfer.files.length) return;
  fileInput.files = e.dataTransfer.files;
  fileInput.dispatchEvent(new Event('change'));
});

// The GIF chosen in the picker. A picked file wins over it when posting.
let pickedGif = null;
const gifPanel = $('#gif-panel');
const gifGrid = $('#gif-grid');
const gifMsg = $('#gif-msg');
const gifPicked = $('#gif-picked');

// The picked GIF replaces the drop zone at the top of the form, so the user sees what will be posted.
function paintPickedGif() {
  gifPicked.replaceChildren();
  gifPicked.hidden = !pickedGif;
  dropZone.hidden = !!pickedGif;
  if (!pickedGif) return;
  gifPicked.append(
    el('img', { src: pickedGif.preview, alt: '', className: 'gif-thumb' }),
    el('div', { className: 'gif-meta' },
      el('span', { className: 'gif-title', textContent: `GIF: ${pickedGif.title || 'untitled'}` }),
      el('div', { className: 'gif-actions' },
        el('button', { type: 'button', className: 'btn ghost', textContent: 'Change GIF', onclick: () => openGifPanel(true) }),
        el('button', { type: 'button', className: 'btn ghost', textContent: 'Remove', onclick: () => { pickedGif = null; paintPickedGif(); } }))),
  );
}

function openGifPanel(open) {
  gifPanel.hidden = !open;
  $('#gif-open').setAttribute('aria-expanded', String(open));
  if (open) $('#gif-q').focus();
}

function pickGif(g) {
  pickedGif = g;
  fileInput.value = '';
  showDropPreview(null);
  openGifPanel(false); // close the search, so the chosen GIF is what the user sees next
  paintPickedGif();
  notify('GIF added to your post');
}

async function searchGifs(q) {
  q = q.trim();
  gifGrid.replaceChildren();
  if (!q) { gifMsg.textContent = 'Type a search, then press Enter.'; return; }
  gifMsg.textContent = 'Searching…';
  try {
    const { gifs } = await api('GET', `/api/gifs?q=${encodeURIComponent(q)}`);
    gifMsg.textContent = gifs.length ? '' : 'No GIFs found. Try other words.';
    gifGrid.replaceChildren(...gifs.map((g) => el('button', {
      type: 'button', className: 'gif-tile', 'aria-label': `Use GIF: ${g.title || 'untitled'}`,
      onclick: () => pickGif(g),
    }, el('img', { src: g.preview, alt: '', loading: 'lazy' }))));
  } catch (err) {
    gifMsg.textContent = err.message;
  }
}

$('#gif-open').onclick = () => openGifPanel(gifPanel.hidden);
// Search on Enter only: each search is a Giphy request, and the free tier has a limit.
$('#gif-q').onkeydown = (e) => {
  if (e.key === 'Enter') { e.preventDefault(); searchGifs(e.target.value); }
};

$('#upload').onsubmit = async (e) => {
  e.preventDefault();
  const picked = e.target.image.files[0];
  if (picked && picked.size > fileLimit(picked)) { showError(`That file is over ${limitText(picked)}. Choose a smaller one.`); return; }
  if (!picked && !pickedGif && !e.target.caption.value.trim()) { showError('Write a title or add an image first.'); return; }
  const bar = $('#upload-progress');
  // The first button in the form is the emoji button, so select Post by its class.
  const button = e.target.querySelector('button.primary');
  bar.hidden = false;
  bar.value = 0;
  button.disabled = true;
  try {
    const body = new FormData(e.target);
    if (!picked && pickedGif) body.append('gifUrl', pickedGif.url);
    await uploadWithProgress('/api/memes', body, (fraction) => { bar.value = Math.round(fraction * 100); });
    e.target.reset();
    pickedGif = null;
    paintPickedGif();
    gifGrid.replaceChildren();
    gifMsg.textContent = '';
    $('#gif-q').value = '';
    gifPanel.hidden = true;
    $('#gif-open').setAttribute('aria-expanded', 'false');
    dropZone.classList.remove('error');
    $('#drop-label').textContent = DROP_TEXT;
    showDropPreview(null);
    notify('Posted');
    await loadFeed(1);
  } catch (err) {
    showError(err.message);
  } finally {
    bar.hidden = true;
    button.disabled = false;
  }
};

document.querySelectorAll('.tab').forEach((tab) => {
  tab.onclick = () => {
    state.sort = tab.dataset.sort;
    document.querySelectorAll('.tab').forEach((t) => t.setAttribute('aria-pressed', String(t === tab)));
    loadFeed(1);
  };
});

$('#prev').onclick = () => { loadFeed(state.page - 1); window.scrollTo({ top: 0 }); };
$('#next').onclick = () => { loadFeed(state.page + 1); window.scrollTo({ top: 0 }); };

// ---- live updates ----
// Other people's changes show a banner instead of reloading, so nothing you're typing is lost.
// Your own changes already refresh the page, so the server marks them "self" and they don't trigger the banner.
// The server decides "self" or "other" from who opened the stream, so it is reopened after login and logout.
let events = null;
function listenForChanges() {
  const banner = $('#new-banner');
  if (events) events.close();
  events = new EventSource('/api/events');
  events.addEventListener('changed', (e) => {
    if (e.data !== 'other') return;
    banner.hidden = false;
    refreshNotes();
  });
}
$('#new-banner').onclick = () => {
  $('#new-banner').hidden = true;
  loadFeed();
};

// ---- profile and moderation ----
const ACCEPT_AVATAR = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
let profileOpener = null;

// The sidebar picture button, created once and kept just before #who-name.
function paintWhoAvatar() {
  let b = $('#who-avatar');
  if (!b) {
    b = el('button', { id: 'who-avatar', className: 'who-avatar', type: 'button', title: 'Your profile picture', onclick: openProfile });
    $('#who-name').before(b);
  }
  b.hidden = !me;
  if (!me) return;
  b.setAttribute('aria-label', 'Profile picture, change');
  b.replaceChildren(avatar(me));
}

function paintProfile() {
  $('#profile-pic').replaceChildren(avatar(me));
  $('#profile-remove').hidden = !me.avatar;
  $('#profile-err').textContent = '';
}

function openProfile() {
  if (!me) return;
  profileOpener = document.activeElement;
  paintProfile();
  $('#profile').showModal();
}

$('#profile').addEventListener('close', () => { if (profileOpener && profileOpener.isConnected) profileOpener.focus(); profileOpener = null; });
$('#profile-close').onclick = () => $('#profile').close();

$('#profile-file').onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const err = $('#profile-err');
  if (!ACCEPT_AVATAR.includes(file.type)) { err.textContent = 'Use a JPG, PNG, GIF or WebP picture.'; return; }
  if (file.size > 2 * 1024 * 1024) { err.textContent = 'That picture is over 2 MB. Pick a smaller one.'; return; }
  const form = new FormData();
  form.append('image', file);
  try {
    me.avatar = (await api('POST', '/api/me/avatar', form)).avatar;
    paintWhoAvatar(); paintProfile(); loadFeed();
    notify('Profile picture updated');
  } catch (ex) { err.textContent = ex.message; }
};

$('#profile-remove').onclick = async () => {
  try {
    await api('DELETE', '/api/me/avatar');
    me.avatar = null;
    paintWhoAvatar(); paintProfile(); loadFeed();
    notify('Profile picture removed');
  } catch (ex) { $('#profile-err').textContent = ex.message; }
};

// The "⋯" next to an author, for admins looking at someone else's post or comment. u.uid is the author's id.
function modButton(u) {
  if (!me || !me.is_admin || !u.uid || who(u) === who(me)) return '';
  const b = el('button', { className: 'mod-btn', type: 'button', textContent: '⋯', 'aria-label': `Moderate ${who(u)}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false' });
  b.onclick = (e) => { e.stopPropagation(); openModMenu(b, u); };
  return b;
}

let modMenu = null;
function closeModMenu(refocus = true) {
  if (!modMenu) return;
  const { menu, btn } = modMenu;
  modMenu = null;
  menu.remove();
  btn.setAttribute('aria-expanded', 'false');
  document.removeEventListener('pointerdown', onModOutside, true);
  document.removeEventListener('keydown', onModKey, true);
  if (refocus && btn.isConnected) btn.focus();
}
const onModOutside = (e) => { if (modMenu && !modMenu.menu.contains(e.target) && e.target !== modMenu.btn) closeModMenu(false); };
function onModKey(e) {
  if (e.key === 'Escape') { e.preventDefault(); closeModMenu(); return; }
  const items = [...modMenu.menu.querySelectorAll('[role=menuitem]')];
  const i = items.indexOf(document.activeElement);
  if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
  if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
  if (e.key === 'Tab') closeModMenu(false);
}

function openModMenu(btn, u) {
  if (modMenu && modMenu.btn === btn) { closeModMenu(); return; }
  closeModMenu(false);
  const act = (label, confirmText, path, done) => el('button', { className: 'menu-item bad', type: 'button', role: 'menuitem', textContent: label, onclick: async () => {
    closeModMenu();
    if (!await confirmAction(confirmText, label)) return;
    try { await api('DELETE', path); notify(done); loadFeed(); } catch (err) { showError(err.message); }
  } });
  const items = [];
  if (u.avatar) items.push(act('Remove profile picture', `Remove the profile picture of ${who(u)}?`, `/api/users/${u.uid}/avatar`, 'Profile picture removed'));
  items.push(act('Delete account', 'Delete this account and everything it posted, for everyone? This cannot be undone.', `/api/users/${u.uid}`, 'Account deleted'));
  const menu = el('div', { className: 'menu', role: 'menu', 'aria-label': `Moderate ${who(u)}` }, ...items);
  document.body.append(menu);
  const r = btn.getBoundingClientRect();
  menu.style.top = `${Math.min(r.bottom + 4, window.innerHeight - menu.offsetHeight - 8) + window.scrollY}px`;
  menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + window.scrollX}px`;
  btn.setAttribute('aria-expanded', 'true');
  modMenu = { menu, btn };
  document.addEventListener('pointerdown', onModOutside, true);
  document.addEventListener('keydown', onModKey, true);
  items[0].focus();
}

// ---- lightbox ----
// A post or comment image: grey pulsing placeholder at the right aspect ratio, fades in once loaded, click opens the lightbox.
function mediaImg(src, alt, cls, label) {
  const img = el('img', { className: `${cls} media-img`.trim(), alt, loading: 'lazy', decoding: 'async' });
  const box = el('button', { type: 'button', className: 'media is-loading', 'aria-label': `View full size: ${label}` }, img);
  img.onload = () => {
    box.style.setProperty('--ar', `${img.naturalWidth || 4}/${img.naturalHeight || 3}`);
    box.classList.remove('is-loading');
    img.classList.add('loaded');
  };
  img.onerror = () => box.classList.remove('is-loading');
  box.onclick = () => openLightbox(img.currentSrc || src, alt, box);
  img.src = src;
  return box;
}

let lightboxOpener = null;
function openLightbox(src, alt, opener) {
  lightboxOpener = opener;
  const img = $('#lightbox-img');
  img.src = src;
  img.alt = alt;
  $('#lightbox').showModal();
}
$('#lightbox-close').onclick = () => $('#lightbox').close();
// A click on the backdrop lands on the dialog element itself; a click on the image or button has another target.
$('#lightbox').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
$('#lightbox').addEventListener('close', () => {
  $('#lightbox-img').removeAttribute('src');
  if (lightboxOpener && lightboxOpener.isConnected) lightboxOpener.focus();
  lightboxOpener = null;
});

(async () => {
  applyTheme(document.documentElement.dataset.theme === 'dark');
  try {
    EMOJIS = (await api('GET', '/api/config')).emojis;
    await loadEmojis();
    me = await api('GET', '/api/me');
  } catch (err) {
    showError(`Couldn't start the board. ${err.message} Reload the page to try again.`);
    return;
  }
  render();
  await loadFeed();
  listenForChanges();
})();
