const $ = (sel) => document.querySelector(sel);
const EMOJIS = ['😂', '👍', '❤️', '🔥', '💀'];
let me = null;
// nickname#tag keeps two people with the same nickname apart
const who = (u) => `${u.nickname}#${u.tag}`;
let authMode = 'login';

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
  $('#auth-title').textContent = reg ? 'Create account' : 'Log in';
  nick.hidden = !reg;
  nick.required = reg;
  $('#auth-switch').textContent = reg ? 'Have an account? Log in' : 'New here? Register';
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

  const commentBox = el('div', { className: 'comments', hidden: true });
  const toggle = el('button', {
    className: 'link',
    textContent: `💬 ${m.comment_count}`,
    onclick: async () => {
      commentBox.hidden = !commentBox.hidden;
      if (!commentBox.hidden) await loadComments(m.id, commentBox, toggle);
    },
  });

  return el('article', { className: 'meme' },
    el('div', { className: 'meta', textContent: `${who(m)} · ${new Date(m.created).toLocaleString()}` }),
    m.caption ? el('p', { className: 'caption', textContent: m.caption }) : '',
    el('img', { src: m.file, alt: m.caption || 'meme', loading: 'lazy' }),
    el('div', { className: 'actions' }, reactBar, toggle),
    commentBox,
  );
}

async function loadComments(id, box, toggle) {
  const list = await api('GET', `/api/memes/${id}/comments`);
  toggle.textContent = `💬 ${list.length}`;
  const input = el('input', { type: 'text', placeholder: me ? 'Write a comment…' : 'Log in to comment', maxLength: 500, disabled: !me });
  const send = el('button', {
    textContent: 'Send',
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

async function loadFeed() {
  const memes = await api('GET', `/api/memes?sort=${$('#sort').value}`);
  $('#feed').replaceChildren(...memes.map(renderMeme));
  if (!memes.length) $('#feed').append(el('p', { className: 'empty', textContent: 'No memes yet. Be the first.' }));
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
    await loadFeed();
  } catch (err) {
    alert(err.message);
  }
};

$('#sort').onchange = loadFeed;

(async () => {
  me = await api('GET', '/api/me');
  render();
  await loadFeed();
})();
