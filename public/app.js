const $ = (sel) => document.querySelector(sel);
const EMOJIS = ['😂', '👍', '❤️', '🔥', '💀', '😢'];
let me = null;
// nickname#tag keeps two people with the same nickname apart
const who = (u) => `${u.nickname}#${u.tag}`;
let authMode = 'login';
// open: ids of memes whose comment panel the user opened. Kept so a feed reload (react, login, paging) doesn't close them.
const state = { sort: 'new', page: 1, pages: 1, open: new Set() };

// Tiny DOM helper. Text always goes through textContent, so user input can't inject HTML.
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children);
  return node;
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

function renderMeme(m) {
  const reactBar = el('div', { className: 'reacts' }, ...EMOJIS.map((e) => el('button', {
    className: m.mine === e ? 'on' : '',
    textContent: `${e} ${m.reactions[e] || ''}`.trim(),
    disabled: !me,
    title: me ? '' : 'Log in to react',
    onclick: () => react(m.id, e),
  })));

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
  if (state.open.has(m.id)) loadComments(m.id, commentBox, toggle).catch((err) => alert(err.message));

  return el('article', { className: 'meme' },
    el('div', { className: 'meme-head' }, el('b', { textContent: who(m) }), ` · ${new Date(m.created).toLocaleString()}`),
    m.caption ? el('h3', { className: 'caption', textContent: m.caption }) : '',
    el('img', { src: m.file, alt: m.caption || 'meme', loading: 'lazy' }),
    el('div', { className: 'actions' }, reactBar, toggle),
    commentBox,
  );
}

async function loadComments(id, box, toggle) {
  const list = await api('GET', `/api/memes/${id}/comments`);
  toggle.textContent = `💬 ${list.length} comments`;
  const input = el('input', { type: 'text', placeholder: me ? 'Write a comment…' : 'Log in to comment', maxLength: 500, disabled: !me });
  const send = el('button', {
    className: 'btn primary',
    textContent: 'Reply',
    disabled: !me,
    onclick: async () => {
      if (!input.value.trim()) return;
      try {
        await api('POST', `/api/memes/${id}/comments`, { body: input.value });
        await loadComments(id, box, toggle);
      } catch (err) {
        alert(err.message);
      }
    },
  });
  box.replaceChildren(
    ...list.map((c) => el('p', {}, el('b', { textContent: who(c) }), ` ${c.body}`)),
    el('div', { className: 'comment-form' }, input, send),
  );
}

async function loadFeed(page = state.page) {
  const data = await api('GET', `/api/memes?sort=${state.sort}&page=${page}`);
  state.page = data.page;
  state.pages = data.pages;
  $('#feed').replaceChildren(...data.memes.map(renderMeme));
  if (!data.memes.length) $('#feed').append(el('p', { className: 'empty', textContent: 'No memes yet. Be the first.' }));
  $('#page-info').textContent = `Page ${data.page} of ${data.pages}`;
  $('#prev').disabled = data.page <= 1;
  $('#next').disabled = data.page >= data.pages;
}

async function react(id, emoji) {
  try {
    await api('PUT', `/api/memes/${id}/react`, { emoji });
    await loadFeed();
  } catch (err) {
    alert(err.message);
  }
}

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
    await loadFeed();
  } catch (err) {
    $('#auth-err').textContent = err.message;
  }
};

$('#logout-btn').onclick = async () => {
  await api('POST', '/api/logout');
  me = null;
  render();
  await loadFeed();
};

$('#upload').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api('POST', '/api/memes', new FormData(e.target));
    e.target.reset();
    $('#drop-label').textContent = 'Choose an image (jpg, png, gif or webp, max 5 MB)';
    await loadFeed(1);
  } catch (err) {
    alert(err.message);
  }
};

$('#upload input[type=file]').onchange = (e) => {
  const f = e.target.files[0];
  $('#drop-label').textContent = f ? `Selected: ${f.name}` : 'Choose an image (jpg, png, gif or webp, max 5 MB)';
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

(async () => {
  me = await api('GET', '/api/me');
  render();
  await loadFeed();
})();
