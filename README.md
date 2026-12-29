# Anonymous Meme Forum

A small internal meme board. Users create an account with a nickname, user ID and password (no email). They can post memes, react with emojis, and comment. Other users see the nickname plus a short tag, never the user ID.

## Features

- Register and log in with nickname, user ID and password
- Each account shows as `nickname#tag` (the tag is random, so two people can share a nickname)
- Upload memes (jpg, png, gif, webp; max 5 MB) with an optional caption
- Uploads are re-encoded on the server, which strips metadata such as EXIF and GPS
- Feed sortable by newest or most reactions, 10 posts per page with Prev/Next
- Six reactions per meme (😂 👍 ❤️ 🔥 💀 😢). Click the same one again to remove it; click another to switch
- Comments on memes (max 500 characters)
- Guests can browse, but must log in to post, react or comment
- Sessions last 30 days. Login locks an account for 15 minutes after 5 wrong passwords

## Tech stack

- **Backend:** Node.js 22 + Express 5, multer for uploads, sharp for image re-encoding, express-rate-limit
- **Database:** SQLite via Node's built-in `node:sqlite` (no database server to install)
- **Frontend:** plain HTML, CSS and JavaScript in `public/` (no build step)
- **Passwords:** hashed with `crypto.scrypt`

## Requirements

- **Node.js 22.13 or newer** (check with `node -v`). Get it from https://nodejs.org or with `nvm install 22`.
- npm (comes with Node)
- Git (to clone the repo)

## Setup

```bash
# 1. Clone the repository
git clone https://github.com/minar-strativ/anonymous-meme.git
cd anonymous-meme

# 2. Install dependencies (sharp downloads a prebuilt image library for your OS)
npm install

# 3. Start the server
npm start
```

Open http://localhost:3000 in your browser.

The first start creates two things next to the code. Both are gitignored:

- `forum.db`: the SQLite database with users, memes, reactions and comments
- `uploads/`: uploaded images

Upgrading from an older checkout: the first start migrates the database automatically. Existing users keep their accounts, get a tag, and are logged out once because old sessions have no expiry.

### Changing the port

```bash
PORT=8080 npm start          # macOS / Linux
set PORT=8080 && npm start   # Windows (cmd)
$env:PORT=8080; npm start    # Windows (PowerShell)
```

### Resetting all data

Stop the server, then delete the database and uploads:

```bash
rm -rf forum.db forum.db-shm forum.db-wal uploads
```

The next `npm start` creates an empty forum.

## Running the tests

The tests call the API over HTTP, so the server must be running first.

```bash
# terminal 1
npm start

# terminal 2
npm test
```

Expected output ends with `28/28 passed`. The tests create their own uniquely named users and memes, so you can run them more than once.

Two things to know:

- **Rate limit:** the suite makes about 25 login and registration requests per run, and the default limit is 50 per 15 minutes per IP. Running the suite several times in a row will hit it. Start the server with a higher limit for repeated runs: `AUTH_RATE_LIMIT=1000 npm start`.
- **Session expiry test:** it edits `forum.db` directly, so it runs only when that file sits next to `server.js`. Against a remote server it is skipped.

To run the tests against another server, set `BASE_URL`, for example `BASE_URL=http://localhost:8080 npm test`.

## Project structure

```
anonymous-meme/
├── server.js          # Express server: routes, auth, uploads, database setup
├── test.js            # End-to-end API tests (run with npm test)
├── public/
│   ├── index.html     # Page layout, create-post box and login/register dialog
│   ├── app.js         # Frontend logic (feed, pagination, reactions, comments, auth)
│   └── style.css      # Reddit-style theme
├── package.json
└── README.md
```

## API overview

| Method | Path | Login | Purpose |
|---|---|---|---|
| GET | `/api/me` | no | Current user's nickname and tag, or `null` |
| POST | `/api/register` | no | `{ nickname, userId, password }`, creates account and logs in |
| POST | `/api/login` | no | `{ userId, password }` |
| POST | `/api/logout` | no | Ends the session |
| GET | `/api/memes?sort=new\|top&page=N` | no | Feed, 10 per page. Returns `{ memes, page, pages, total }`. Out-of-range pages are clamped |
| POST | `/api/memes` | yes | Multipart form: `image` (file), `caption` (optional) |
| PUT | `/api/memes/:id/react` | yes | `{ emoji }`, toggles or switches the reaction |
| GET | `/api/memes/:id/comments` | no | List comments on a meme |
| POST | `/api/memes/:id/comments` | yes | `{ body }` |

Rules:

- **User ID:** 3–20 characters (a–z, 0–9, `_`), stored lowercase. Must be unique.
- **Password:** 6–200 characters.
- **Nickname:** up to 30 characters. Invisible and control characters are removed and look-alike Unicode is normalised. Nicknames don't need to be unique.
- **Tag:** 4 random hex characters assigned at registration. Shown as `nickname#tag`.
- **Login lockout:** after 5 wrong passwords for one user ID, login for that ID returns 429 for 15 minutes, even with the right password. Other accounts are not affected.
- **Rate limit:** 50 register and login requests per IP per 15 minutes.

## Troubleshooting

- **`npm start` fails with "node:sqlite" or a syntax error:** your Node version is too old. Run `node -v` and upgrade to 22.13 or newer.
- **Node prints "ExperimentalWarning: SQLite is an experimental feature":** this is expected on Node 22 and harmless.
- **`npm install` fails on sharp:** upgrade npm and retry. sharp needs a prebuilt binary for your OS and CPU, which current npm installs fetch automatically.
- **Port 3000 already in use:** start on another port (see "Changing the port").
- **Upload rejected with "Pick an image":** only jpg, png, gif and webp files up to 5 MB are accepted.
- **Upload rejected with "not a valid image":** the file's content isn't an image, even if its extension or type says it is.
- **"Too many failed attempts" on login:** wait 15 minutes. The lock is held in memory, so restarting the server also clears it.
- **"Too many attempts, try again in 15 minutes":** the per-IP rate limit was hit. Wait, or raise `AUTH_RATE_LIMIT` for local testing.

## Known limits

This is built for an internal trial. Before exposing it outside the office, add:

- Moderation: deleting memes or comments, reporting, and admin accounts
- Password reset (no email is collected, so a forgotten password means a lost account)
- A "log out everywhere" option, which needs a password-change endpoint first
- HTTPS. The session cookie is not marked `Secure` yet, so it only works safely over HTTPS
- Shared state across processes: login lockout and rate limits are per process, so run one server instance
- Registration reveals whether a user ID is taken (the response says so). Rate limiting slows bulk probing but doesn't prevent it
- An attacker can lock a known user ID by failing 5 times. The account owner waits 15 minutes
