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
// q: search text; by: one author as nickname#tag. Both are sent to the server with the feed request.
const state = { sort: 'new', page: 1, pages: 1, open: new Set(), q: '', by: '' };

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

// Errors show in a live region instead of a blocking alert(), so the page stays usable.
let toastTimer;
function showError(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 6000);
}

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
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function render() {
  $('#who-name').textContent = me ? `Hi, ${who(me)}` : '';
  $('#login-btn').hidden = !!me;
  $('#register-btn').hidden = !!me;
  $('#logout-btn').hidden = !me;
  $('#upload-box').hidden = !me;
  $('#bell-wrap').hidden = !me;
  refreshNotes();
}

function openAuth(mode) {
  authMode = mode;
  const reg = mode === 'register';
  const nick = $('#auth-form [name=nickname]');
  $('#auth-title').textContent = reg ? 'Join the forum' : 'Welcome back';
  $('#auth-sub').textContent = reg ? 'Pick a nickname. You get a tag too, like Alex#4f2a.' : 'Log in to post, react and comment.';
  nick.hidden = !reg;
  nick.required = reg;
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
function reactionBar(counts, mine, onReact, extraClass = '') {
  const codes = [...EMOJIS, ...Object.keys(counts).filter((k) => !EMOJIS.includes(k))];
  const buttons = codes.map((e) => el('button', {
    className: mine === e ? 'on' : '',
    disabled: !me,
    title: me ? (e.startsWith(':') ? e : '') : 'Log in to react',
    'aria-label': `React with ${e}`,
    'aria-pressed': String(mine === e),
    onclick: () => onReact(e),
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
  if (picker) picker.remove();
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
  document.body.append(picker);
  await loadEmojis(); // fresh list, so emojis added a minute ago are there
  if (!picker || pickerAnchor !== anchor) return; // closed or replaced while loading
  paintPicker();
  placePicker();
  picker.focus();
}

function paintPicker() {
  const pick = (code) => { const f = pickerPick; closePicker(); f(code); };
  const tile = (code, label) => el('button', { type: 'button', className: 'emo', title: label, 'aria-label': label, onclick: () => pick(code) }, emojiNode(code));
  const defaults = EMOJIS.map((e) => el('span', { className: 'emo-wrap' }, tile(e, e)));
  const custom = Object.entries(CUSTOM).map(([name, c]) => {
    const wrap = el('span', { className: 'emo-wrap' }, tile(`:${name}:`, `:${name}: by ${who(c)}`));
    if (c.can_delete) wrap.append(el('button', { type: 'button', className: 'emo-del', textContent: '✕', 'aria-label': `Delete :${name}:`, title: 'Delete this emoji', onclick: () => removeEmoji(name) }));
    return wrap;
  });
  picker.replaceChildren(
    el('div', { className: 'picker-head' },
      el('span', { className: 'picker-title', textContent: 'Emojis' }),
      el('button', { type: 'button', className: 'attach-clear', textContent: '✕', 'aria-label': 'Close emoji picker', onclick: closePicker })),
    el('div', { className: 'emo-grid' }, ...defaults, ...custom),
    custom.length ? '' : el('p', { className: 'picker-hint', textContent: 'No custom emojis yet. Add the first one below.' }),
    el('div', { className: 'picker-title', textContent: 'Add your own' }),
    me ? emojiUploadForm() : el('p', { className: 'picker-hint', textContent: 'Log in to add your own emoji.' }),
  );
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
    if (!file.files[0]) { msg.textContent = 'Choose an image first.'; return; }
    const body = new FormData();
    body.append('name', nameInput.value);
    body.append('image', file.files[0]);
    add.disabled = true;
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
    }
  };
  return form;
}

async function removeEmoji(name) {
  if (!confirm(`Delete :${name}: for everyone? Reactions that use it are removed too.`)) return;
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
  const anchor = pickerAnchor;
  closePicker();
  anchor.focus();
});
window.addEventListener('scroll', placePicker, { passive: true });
window.addEventListener('resize', placePicker);

// The post box has its own emoji button for the caption.
$('#caption-emoji').onclick = (e) => {
  const input = $('#upload input[name=caption]');
  openPicker(e.currentTarget, (code) => insertAtCursor(input, code.startsWith(':') ? `${code} ` : code));
};

function renderMeme(m) {
  const reactBar = reactionBar(m.reactions, m.mine, (e) => react(m.id, e));

  const commentBox = el('div', { className: 'comments', hidden: !state.open.has(m.id) });
  const toggle = el('button', {
    className: 'comment-toggle',
    textContent: `💬 ${m.comment_count} comments`,
    onclick: async () => {
      if (state.open.has(m.id)) {
        state.open.delete(m.id);
        commentBox.hidden = true;
      } else {
        state.open.add(m.id);
        commentBox.hidden = false;
        await loadComments(m.id, commentBox, toggle);
      }
    },
  });
  if (state.open.has(m.id)) loadComments(m.id, commentBox, toggle).catch((err) => showError(err.message));

  return el('article', { className: 'meme' },
    el('div', { className: 'meme-head' }, authorLink(m), ` · ${new Date(m.created).toLocaleString()}`),
    m.caption ? el('h3', { className: 'caption' }, ...bodyNodes(m.caption)) : '',
    el('img', { src: m.file, alt: m.caption || 'meme', loading: 'lazy' }),
    el('div', { className: 'actions' }, reactBar, toggle, m.can_delete ? deleteButton(() => removeMeme(m.id), 'post') : ''),
    commentBox,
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

async function postComment(text, parentId, ctx, file = null) {
  if (!text.trim() && !file) return;
  const form = new FormData();
  form.append('body', text);
  if (parentId !== null) form.append('parentId', String(parentId));
  if (file) form.append('image', file);
  try {
    await api('POST', `/api/memes/${ctx.memeId}/comments`, form);
    // A new top-level comment is the newest, so show the last page; a reply stays on the page it belongs to.
    await ctx.reload(parentId === null ? Number.MAX_SAFE_INTEGER : undefined);
  } catch (err) {
    showError(err.message);
  }
}

// Text box, image attach button and Send. Used for new comments and for replies.
function composer(placeholder, onSend, disabled = !me) {
  const input = el('input', { type: 'text', placeholder, maxLength: 500, disabled });
  // The input lives inside the label, so the browser opens the file dialog itself (no script click needed).
  const file = el('input', { type: 'file', accept: 'image/jpeg,image/png,image/gif,image/webp', className: 'file-hidden', disabled });
  const picked = el('span', { className: 'attach-name' });
  const emojiBtn = el('button', { type: 'button', className: 'btn ghost attach', textContent: '☺', title: 'Insert an emoji', 'aria-label': 'Insert emoji', disabled });
  emojiBtn.onclick = () => openPicker(emojiBtn, (code) => insertAtCursor(input, code.startsWith(':') ? `${code} ` : code));
  const attachText = el('span', { textContent: 'Add image' });
  const attach = el('label', { className: `btn ghost attach choose${disabled ? ' is-disabled' : ''}`, title: 'Add an image to your comment (jpg, png, gif or webp, max 5 MB)' }, attachText, file);
  const clear = el('button', { className: 'attach-clear', textContent: '✕', 'aria-label': 'Remove image', hidden: true,
    onclick: () => { file.value = ''; file.onchange(); } });
  file.onchange = () => {
    const f = file.files[0];
    picked.textContent = f ? f.name : '';
    clear.hidden = !f;
    attachText.textContent = f ? 'Change image' : 'Add image';
  };
  const send = el('button', { className: 'btn primary', textContent: 'Send', disabled, onclick: () => onSend(input.value, file.files[0] ?? null) });
  // Enter sends too, except while an input method (IME) is still composing a character.
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); send.click(); } });
  return el('div', { className: 'comment-form' }, input, emojiBtn, attach, picked, clear, send);
}

async function reactComment(id, emoji, ctx) {
  try {
    await api('PUT', `/api/comments/${id}/react`, { emoji });
    await ctx.reload();
  } catch (err) {
    showError(err.message);
  }
}

// One comment, plus its replies (replies are one level deep, so replies never have children).
function commentNode(c, replies, ctx) {
  const root = c.parent_id ?? c.id;
  const replyForm = composer('Write a reply…', (text, file) => postComment(text, root, ctx, file));
  replyForm.hidden = true;
  const replyInput = replyForm.querySelector('input[type=text]');
  const replyBtn = el('button', {
    className: 'comment-toggle',
    textContent: '↩ Reply',
    disabled: !me,
    title: me ? '' : 'Log in to reply',
    onclick: () => {
      replyForm.hidden = !replyForm.hidden;
      if (!replyForm.hidden) {
        // Tag the person being replied to, so the reply reads as an answer.
        if (!replyInput.value) replyInput.value = `@${who(c)} `;
        replyInput.focus();
      }
    },
  });
  const reacts = reactionBar(c.reactions, c.mine, (e) => reactComment(c.id, e, ctx), 'small');

  return el('div', { className: c.parent_id === null ? 'comment' : 'comment reply' },
    el('div', { className: 'c-head' }, authorLink(c), ` · ${new Date(c.created).toLocaleString()}`),
    el('p', { className: 'c-body' }, ...bodyNodes(c.body)),
    c.image ? el('img', { className: 'c-img', src: c.image, alt: 'comment image', loading: 'lazy' }) : '',
    el('div', { className: 'c-actions' }, reacts, replyBtn, c.can_delete ? deleteButton(() => removeComment(c.id, ctx), 'comment') : ''),
    replyForm,
    replies.length ? el('div', { className: 'replies' }, ...replies.map((r) => commentNode(r, [], ctx))) : '',
  );
}

// 20 top-level comments per page; the server clamps an out-of-range page to the last one.
async function loadComments(memeId, box, toggle, page = 1) {
  const data = await api('GET', `/api/memes/${memeId}/comments?page=${page}`);
  toggle.textContent = `💬 ${data.count} comments`;
  const ctx = { memeId, reload: (next = data.page) => loadComments(memeId, box, toggle, next) };
  const roots = data.comments.filter((c) => c.parent_id === null);
  const pager = data.pages > 1 ? el('div', { className: 'comment-pager' },
    el('button', { className: 'comment-toggle', textContent: '‹ Prev', disabled: data.page <= 1,
      onclick: () => loadComments(memeId, box, toggle, data.page - 1) }),
    el('span', { textContent: `Page ${data.page} of ${data.pages}` }),
    el('button', { className: 'comment-toggle', textContent: 'Next ›', disabled: data.page >= data.pages,
      onclick: () => loadComments(memeId, box, toggle, data.page + 1) }),
  ) : '';
  box.replaceChildren(
    ...roots.map((c) => commentNode(c, data.comments.filter((r) => r.parent_id === c.id), ctx)),
    pager,
    composer(me ? 'Write a comment…' : 'Log in to comment', (text, file) => postComment(text, null, ctx, file)),
  );
}

// A nickname#tag button that opens that person's posts.
function authorLink(u) {
  return el('button', { className: 'author', textContent: who(u), title: 'Show posts by this person',
    onclick: () => { state.by = who(u); state.q = ''; $('#search input').value = ''; loadFeed(1); window.scrollTo({ top: 0 }); } });
}

function paintFilter() {
  const f = $('#filter');
  const parts = [];
  if (state.q) parts.push(`Search: “${state.q}”`);
  if (state.by) parts.push(`Posts by ${state.by}`);
  f.hidden = parts.length === 0;
  f.replaceChildren(
    el('span', { textContent: parts.join(' · ') }),
    el('button', { className: 'comment-toggle', textContent: 'Clear', onclick: () => {
      state.q = ''; state.by = ''; $('#search input').value = ''; loadFeed(1);
    } }),
  );
}

async function loadFeed(page = state.page) {
  const params = new URLSearchParams({ sort: state.sort, page: String(page), q: state.q, by: state.by });
  const [data] = await Promise.all([api('GET', `/api/memes?${params}`), loadEmojis()]);
  state.page = data.page;
  state.pages = data.pages;
  $('#feed').replaceChildren(...data.memes.map(renderMeme));
  if (!data.memes.length) $('#feed').append(el('p', { className: 'empty', textContent: state.q || state.by ? 'Nothing matches.' : 'No memes yet. Be the first.' }));
  $('#page-info').textContent = `Page ${data.page} of ${data.pages}`;
  $('#prev').disabled = data.page <= 1;
  $('#next').disabled = data.page >= data.pages;
  paintFilter();
}

$('#search').onsubmit = (e) => {
  e.preventDefault();
  state.q = e.target.q.value.trim();
  state.by = '';
  loadFeed(1);
};

// Shown only when the server says the signed-in user may delete this item (author or admin).
function deleteButton(onclick, what) {
  return el('button', { className: 'comment-toggle danger', textContent: '🗑 Delete', 'aria-label': `Delete this ${what}`, onclick });
}

async function removeMeme(id) {
  if (!confirm('Delete this post and its comments for everyone?')) return;
  try {
    await api('DELETE', `/api/memes/${id}`);
    state.open.delete(id);
    await loadFeed();
  } catch (err) {
    showError(err.message);
  }
}

async function removeComment(id, ctx) {
  if (!confirm('Delete this comment and its replies?')) return;
  try {
    await api('DELETE', `/api/comments/${id}`);
    await ctx.reload();
  } catch (err) {
    showError(err.message);
  }
}

async function react(id, emoji) {
  try {
    await api('PUT', `/api/memes/${id}/react`, { emoji });
    await loadFeed();
  } catch (err) {
    showError(err.message);
  }
}

// ---- theme ----
const themeBtn = $('#theme-btn');
function applyTheme(dark) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  themeBtn.textContent = dark ? '☀️' : '🌙';
  themeBtn.title = dark ? 'Switch to light mode' : 'Switch to dark mode';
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
    el('div', { className: 'n-time', textContent: new Date(n.created).toLocaleString() }),
    el('div', { textContent: n.body.length > 120 ? `${n.body.slice(0, 120)}…` : n.body }),
  ));
  $('#bell-panel').replaceChildren(
    el('h4', { textContent: 'Notifications' }),
    ...(items.length ? items : [el('p', { className: 'bell-empty', textContent: 'Nothing yet.' })]),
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
  await refreshNotes();
  const seenBefore = seenTime;
  paintPanel(seenBefore);
  panel.hidden = false;
  expanded.setAttribute('aria-expanded', 'true');
  await markSeen();
  paintBadge();
};

document.addEventListener('click', (e) => {
  if (!$('#bell-wrap').contains(e.target)) $('#bell-panel').hidden = true;
});
setInterval(refreshNotes, 60000);

$('#login-btn').onclick = () => openAuth('login');
$('#register-btn').onclick = () => openAuth('register');
$('#auth-close').onclick = () => $('#auth').close();
$('#auth-switch').onclick = () => openAuth(authMode === 'login' ? 'register' : 'login');

$('#auth-form').onsubmit = async (e) => {
  e.preventDefault();
  const body = Object.fromEntries(new FormData(e.target));
  try {
    me = await api('POST', `/api/${authMode}`, body);
    e.target.reset();
    $('#auth').close();
    render();
    listenForChanges();
    await loadFeed();
  } catch (err) {
    $('#auth-err').textContent = err.message;
  }
};

$('#logout-btn').onclick = async () => {
  await api('POST', '/api/logout');
  me = null;
  render();
  listenForChanges();
  await loadFeed();
};

const DROP_TEXT = 'Choose an image or drop one here (jpg, png, gif or webp, max 5 MB)';
const fileInput = $('#upload input[type=file]');
fileInput.onchange = (e) => {
  const f = e.target.files[0];
  $('#drop-label').textContent = f ? `Selected: ${f.name}` : DROP_TEXT;
};

// Drag-and-drop onto the drop zone. Dropped files go into the same file input the form reads.
const dropZone = $('#upload label.drop');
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

$('#upload').onsubmit = async (e) => {
  e.preventDefault();
  const bar = $('#upload-progress');
  const button = e.target.querySelector('button');
  bar.hidden = false;
  bar.value = 0;
  button.disabled = true;
  try {
    await uploadWithProgress('/api/memes', new FormData(e.target), (fraction) => { bar.value = Math.round(fraction * 100); });
    e.target.reset();
    $('#drop-label').textContent = DROP_TEXT;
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

(async () => {
  applyTheme(document.documentElement.dataset.theme === 'dark');
  EMOJIS = (await api('GET', '/api/config')).emojis;
  await loadEmojis();
  me = await api('GET', '/api/me');
  render();
  await loadFeed();
  listenForChanges();
})();
