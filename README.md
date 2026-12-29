# Anonymous Meme Forum

A small internal meme board. Users create an account with a nickname, user ID and password (no email). They can post memes, react with emojis, and comment. Other users only see nicknames.

## Features

- Register and log in with nickname, user ID and password
- Upload memes (jpg, png, gif, webp; max 5 MB) with an optional caption
- Feed sortable by newest or most reactions
- Five reactions per meme. Click the same one again to remove it; click another to switch
- Comments on memes (max 500 characters)
- Guests can browse, but must log in to post, react or comment

## Tech stack

- **Backend:** Node.js 22 + Express 5, multer for uploads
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

# 2. Install dependencies
npm install

# 3. Start the server
npm start
```

Open http://localhost:3000 in your browser.

The first start creates two things next to the code. Both are gitignored:

- `forum.db`: the SQLite database with users, memes, reactions and comments
- `uploads/`: uploaded images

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

Expected output ends with `12/12 passed`. The tests create their own uniquely named users and memes, so you can run them more than once. To run them against another server, set `BASE_URL`, for example `BASE_URL=http://localhost:8080 npm test`.

## Project structure

```
anonymous-meme/
├── server.js          # Express server: routes, auth, database setup
├── test.js            # End-to-end API tests (run with npm test)
├── public/
│   ├── index.html     # Page layout and login/register dialog
│   ├── app.js         # Frontend logic (feed, reactions, comments, auth)
│   └── style.css      # Styles
├── package.json
└── README.md
```

## API overview

| Method | Path | Login | Purpose |
|---|---|---|---|
| GET | `/api/me` | no | Current user's nickname, or `null` |
| POST | `/api/register` | no | `{ nickname, userId, password }`, creates account and logs in |
| POST | `/api/login` | no | `{ userId, password }` |
| POST | `/api/logout` | no | Ends the session |
| GET | `/api/memes?sort=new\|top` | no | Feed (50 newest or most reacted) |
| POST | `/api/memes` | yes | Multipart form: `image` (file), `caption` (optional) |
| PUT | `/api/memes/:id/react` | yes | `{ emoji }`, toggles or switches the reaction |
| GET | `/api/memes/:id/comments` | no | List comments on a meme |
| POST | `/api/memes/:id/comments` | yes | `{ body }` |

Rules: user ID is 3–20 characters (a–z, 0–9, `_`), stored lowercase. Password is 6–200 characters. Nickname is up to 30 characters.

## Troubleshooting

- **`npm start` fails with "node:sqlite" or a syntax error:** your Node version is too old. Run `node -v` and upgrade to 22.13 or newer.
- **Node prints "ExperimentalWarning: SQLite is an experimental feature":** this is expected on Node 22 and harmless.
- **Port 3000 already in use:** start on another port (see "Changing the port").
- **Upload rejected with "Pick an image":** only jpg, png, gif and webp files up to 5 MB are accepted.

## Known limits

This is built for an internal trial. Before exposing it outside the office, add:

- Moderation: deleting memes or comments, reporting, and admin accounts
- Password reset (no email is collected, so a forgotten password means a lost account)
- Rate limiting on login and registration
- HTTPS. The session cookie is not marked `Secure` yet, so it only works safely over HTTPS
- Pagination beyond the 50 newest or top memes
