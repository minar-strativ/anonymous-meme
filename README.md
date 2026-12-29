# privatekotha

A small internal meme board in the style of Slack. Users create an account with a nickname, user ID and password (no email). They post memes, react with emojis, and comment with text or images, replying in a thread panel. Other users see the nickname plus a short tag, never the user ID.

## Features

- **Accounts:** sign up and log in with nickname, user ID and password. Each account shows as `nickname#tag`; the tag is random, so two people can share a nickname. Sessions last 30 days. Login locks an account for 15 minutes after 5 wrong passwords within 15 minutes.
- **Profile pictures:** click your name in the sidebar and upload a picture (jpg, png, gif or webp, max 2 MB). It is stored re-encoded as a 256x256 webp.
- **Posts:** upload jpg, png, gif or webp (max 5 MB) with an optional caption. Drag and drop works, with a preview before you post. Uploads are re-encoded on the server, which strips metadata such as EXIF and GPS.
- **Feed:** New and Top tabs, 10 posts per page. Click an author's name to see only their posts.
- **Reactions:** six default emojis (😂 💀 🤡 🗿 🫠 😭) are always shown. The emoji picker has the full emoji set with search, categories and recents (data in `public/emoji-data.json`). Click the same emoji again to remove your reaction; click another to switch.
- **Custom emojis:** add one from the picker (a name plus an image). Use it as a reaction, or write `:name:` in text to show it inline. Animated gifs stay animated. You can delete your own; admins can delete any.
- **Comments and threads:** a comment has text, an image, or both. Replies open in a Slack-style thread panel on the right. Under a comment, a summary line shows the reply count and the time of the last reply. Replies go one level deep, and the reply box pre-fills an `@nickname#tag` mention.
- **Image previews:** a placeholder shows while an image loads. Click an image to view it full size in a lightbox.
- **Notifications:** the bell panel lists replies to your comments and comments that `@mention` you. A badge shows the unread count.
- **Dark mode:** the toggle switches themes. The choice is remembered in the browser and starts from your system setting.
- **Live updates:** when someone else changes the board, a "New posts" banner appears. Click it to refresh. Your own changes refresh the feed directly, and the server doesn't say who made a change.
- **Guests** can browse, but must log in to post, react, comment or see notifications.

## Moderation

Moderators are admins. Authors can delete their own posts, comments and emojis. Admins can delete:

- any post (its comments go with it)
- any comment (its replies go with it)
- any custom emoji (reactions that used it go with it)
- any user's profile picture
- any account. This deletes everything the account posted, its custom emojis and reactions, the comments other people left on its posts, and its comments on others' posts. Its image files are removed from disk. Admins can't delete their own account this way.

Admins see a ⋯ button next to an author's name for these actions. Admin rights can't be granted through the website; see "Admins" below.

## Tech stack

- **Backend:** Node.js 22 + Express 5, multer for uploads, sharp for image checks and re-encoding, express-rate-limit
- **Database:** SQLite via Node's built-in `node:sqlite` (no database server to install)
- **Frontend:** plain HTML, CSS and JavaScript in `public/` (no build step)
- **Passwords:** hashed with `crypto.scrypt`

## Requirements

- **Node.js 22.13 or newer** (check with `node -v`). Get it from https://nodejs.org or with `nvm install 22`.
- npm (comes with Node)
- Git (to clone the repo)

## Docker deployment

The project ships a `Dockerfile` and `docker-compose.yml`. The container listens on port 3000 inside a Docker network named `proxy` and publishes no host port, so a Caddy container on the same network reaches it.

1. Once, create the network: `docker network create proxy`
2. Make sure your Caddy container is attached to the `proxy` network.
3. Add this to your Caddyfile, with your domain:

   ```
   memes.example.com {
       reverse_proxy privatekotha:3000
   }
   ```

4. From the project folder, build and start:

   ```bash
   docker compose up -d --build
   ```

5. Create the first admin:

   ```bash
   docker compose exec privatekotha node create-admin.js <userId> '<password>' "<Nickname>"
   ```

6. Follow the logs: `docker compose logs -f privatekotha`

The database lives in `./data` (`forum.db`). Images and profile pictures live in the Docker volume `privatekotha-uploads` (`avatars` is inside it). Back up both.

To move an existing setup: stop the app, copy `forum.db` into `./data/`, then copy the old uploads folder into the volume:

```bash
docker volume create privatekotha-uploads
docker run --rm -v privatekotha-uploads:/dst -v "$PWD/uploads":/src:ro busybox sh -c 'cp -a /src/. /dst/ && chown -R 1000:1000 /dst'
```

The container and service are named `privatekotha`, like the other services on the proxy network. Caddy uses `privatekotha:3000`.

## Setup without Docker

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

- `forum.db`: the SQLite database
- Uploads (memes, comments, emojis and profile pictures in `avatars/`) are in the Docker volume `privatekotha-uploads`

Upgrading from an older checkout: the first start migrates the database automatically. Existing users keep their accounts and get a tag. Everyone is logged out once, because old sessions have no expiry. Nicknames containing `#` have it removed.

### Changing the port

```bash
PORT=8080 npm start          # macOS / Linux
set PORT=8080 && npm start   # Windows (cmd)
$env:PORT=8080; npm start    # Windows (PowerShell)
```

### Admins

Admins are the moderators (see "Moderation"). Admin rights can't be granted through the website or the API. An admin is created on the server with a command:

```bash
node create-admin.js moderator1 'a-strong-password' "Moderator"
```

If the user ID already exists, the command makes that account an admin only when the password you give matches it. A wrong password leaves the account unchanged. Run it on the machine that hosts the forum, and start the server at least once first so the database exists.

### Resetting all data

Stop the server, then delete the database and uploads:

```bash
rm -rf forum.db forum.db-shm forum.db-wal uploads
```

The next `npm start` creates an empty board.

With Docker, back up the uploads volume into `./backup`:

```bash
mkdir -p backup
docker run --rm -v privatekotha-uploads:/src:ro -v "$PWD/backup":/dst busybox tar czf /dst/uploads-$(date +%F).tar.gz -C /src .
```

To reset a Docker install, stop it and remove the volume: `docker compose down && docker volume rm privatekotha-uploads`.

## Running the tests

Browser test: sign-up, posting, reactions, adding and using custom emojis (as a reaction, in a comment, in a post title), the emoji picker as a guest, comment images, sending a comment with Enter, replies, deleting your own comments and posts, delete buttons hidden on other people's content, author view, the bell, the live banner (and no false banner for your own changes), dark mode, wrong password, guest view, logout, and a phone-sized screen. It needs the server running and Chromium once: `npx playwright install chromium`:

```bash
npm run test:e2e
```

Lint, from the project folder:

```bash
npm run lint
```

The tests call the API over HTTP, so the server must be running first.

```bash
# terminal 1
npm start

# terminal 2
npm test
```

Expected output ends with `N/N passed` (with the admin test enabled; one fewer, plus a skipped line, without it). The tests create their own uniquely named users, memes and comments, so you can run them more than once.

Things to know:

- **Rate limit:** the suite makes about 30 login and registration requests per run, and the default limit is 50 per 15 minutes per IP. Repeated runs will hit it, so start the server with a higher limit: `AUTH_RATE_LIMIT=1000 npm start`.
- **Session expiry test:** it edits the database directly. It uses `TEST_DB_FILE` if set, otherwise `forum.db` next to `server.js`. Against a remote server it is skipped.
- **Admin test:** it runs only when `TEST_ADMIN_ID` and `TEST_ADMIN_PASSWORD` are set. It creates that admin with `create-admin.js` against the same database as `TEST_DB_FILE` (or the default), so point it at the database the tested server uses.
- **Database location:** set `DB_FILE` to move the database for the server and `create-admin.js` together.
- **Remote server:** set `BASE_URL`, for example `BASE_URL=http://localhost:8080 npm test`.

## Development process

This section is for anyone changing the code.

### Workflow

1. **Branch** from the default branch with a short descriptive name, for example `feat/comment-images`.
2. **Run locally** with `AUTH_RATE_LIMIT=1000 npm start` so the suite can run repeatedly.
3. **Change the code.** Keep the server and frontend in step: if an API response changes shape, update `public/app.js` and `test.js` in the same change.
4. **Add or update tests** in `test.js` for every new rule, including the failure cases.
5. **Run `npm run lint`, then `npm test` twice.** Lint and both test runs must pass, with no errors in the server log.
6. **Commit in small chunks**, one per logical change, and push after each. Use the commit format below.
7. **Open a pull request** into the default branch and describe what changed and how you tested it. GitHub Actions (`.github/workflows/ci.yml`) runs lint and the test suite against a fresh server on every push and pull request.

### Database changes

The schema lives in two places in `server.js`, and both must change:

- The `CREATE TABLE IF NOT EXISTS` block, which builds a fresh database.
- An idempotent migration after it, which upgrades existing databases. Check for the column with `columns('table')` and only then run `ALTER TABLE`. Example: the `comments.image` migration.

Never change or drop a column in an existing deployment without a migration. Test both paths: a fresh database and an old one.

### Writing tests

- The suite creates memes and comments as it runs, which moves older items down the feed. Put any test that depends on "the newest meme" before the pagination test, which is last in the file.
- Tests run against whatever data is already in the database, so don't assume the feed is empty. Assert relationships (for example, that results are sorted), not exact counts.

### Commit messages

Use `type(scope): subject`, in the imperative, with a body that says why when it isn't obvious.

| Type | Use for |
|---|---|
| `feat` | a new feature |
| `fix` | a bug fix |
| `test` | tests only |
| `docs` | README and comments |
| `chore` | renames, dependencies, config |

Example: `feat(api): threaded replies, comment reactions, notifications and comment images`.

## Project structure

```
anonymous-meme/
├── server.js          # Express server: routes, auth, uploads, notifications, database setup
├── test.js            # End-to-end API tests (run with npm test)
├── public/
│   ├── index.html     # Page layout, sidebar, create-post box, thread panel, dialogs
│   ├── app.js         # Frontend: feed, pagination, reactions, threads, mentions, bell, theme
│   ├── style.css      # Slack-style theme with dark mode
│   └── emoji-data.json # Emoji picker data
├── create-admin.js    # Creates an admin on the server
├── e2e.js             # Browser tests (npm run test:e2e)
├── Dockerfile
├── docker-compose.yml
├── package.json
└── README.md
```

## API overview

| Method | Path | Login | Purpose |
|---|---|---|---|
| GET | `/api/me` | no | Current user's nickname and tag, or `null` |
| POST | `/api/register` | no | `{ nickname, userId, password }`, creates the account and logs in |
| POST | `/api/login` | no | `{ userId, password }` |
| POST | `/api/logout` | no | Ends the session |
| GET | `/api/memes?sort=new\|top&page=N&by=nickname#tag` | no | Feed, 10 per page. Returns `{ memes, page, pages, total }`. `by` shows one author's posts. The API also accepts `q` (caption and nickname search), which the page no longer uses. Out-of-range pages are clamped |
| POST | `/api/memes` | yes | Multipart form: `image` (file), `caption` (optional) |
| PUT | `/api/memes/:id/react` | yes | `{ emoji }`, toggles or switches the reaction |
| GET | `/api/memes/:id/comments` | no | Comments on a meme, flat, each with `id`, `parent_id`, `image`, `reactions` and `mine`. With `?page=N`, returns `{ comments, page, pages, total, count }`: 20 top-level comments per page with their replies (`total` counts top-level comments, `count` counts everything) |
| GET | `/api/notifications/seen` | yes | `{ seen }`: when you last opened your notifications (ms since epoch) |
| PUT | `/api/notifications/seen` | yes | Marks notifications seen now and returns `{ seen }` |
| POST | `/api/memes/:id/comments` | yes | Multipart or JSON: `body`, `parentId` (optional), `image` (optional file) |
| PUT | `/api/comments/:id/react` | yes | `{ emoji }`, toggles or switches the reaction on a comment |
| GET | `/api/emojis` | no | `{ defaults, custom }`: the default emojis and every custom one (`name`, `url`, `nickname`, `tag`, `can_delete`) |
| POST | `/api/emojis` | yes | Multipart form: `name`, `image` (file). Returns `{ ok, name }` |
| DELETE | `/api/emojis/:name` | author or admin | Deletes the emoji, its file, and every reaction that used it |
| DELETE | `/api/memes/:id` | author or admin | Deletes the post, its comments and their files |
| DELETE | `/api/comments/:id` | author or admin | Deletes the comment, its replies and their images |
| POST | `/api/me/avatar` | yes | Multipart form: `image` (file, max 2 MB). Returns `{ avatar }` |
| DELETE | `/api/me/avatar` | yes | Removes your profile picture |
| DELETE | `/api/users/:id/avatar` | admin | Removes that user's profile picture |
| DELETE | `/api/users/:id` | admin | Deletes the account and everything it posted (not your own) |
| GET | `/api/config` | no | Default emojis, emoji picker data and page size |
| GET | `/api/notifications` | yes | Replies to your comments and comments that mention you (`@nickname#tag`), newest 30 |
| GET | `/api/events` | no | Server-Sent Events stream. Sends `event: changed` with `data: self` or `data: other` after each successful change to posts or comments. No user ID is sent. Up to 500 streams; slow readers are dropped |

Rules:

- **User ID:** 3–20 characters (a–z, 0–9, `_`), stored lowercase. Must be unique.
- **Password:** 6–200 characters.
- **Nickname:** up to 30 characters. Invisible and control characters and `#` are removed, and look-alike Unicode is normalised. Nicknames don't need to be unique.
- **Tag:** 4 random hex characters assigned at registration. Shown as `nickname#tag`.
- **Images (memes and comments):** jpg, png, gif or webp, max 5 MB. Checked by content, not just the file name, then re-encoded to strip metadata.
- **Comments:** up to 500 characters of text. A comment needs text, an image, or both.
- **Custom emojis:** the name is 2-24 characters (a-z, 0-9, `_`, stored lowercase) and must be unique. The image is jpg, png, gif or webp, up to 512 KB; it is shrunk to fit 128x128 and re-encoded as webp, which strips metadata. Each person can add 30 and the board holds 300. A reaction must be a default emoji or an existing custom one. In text, `:name:` for an unknown or deleted emoji stays as plain text.
- **Replies:** the parent must be a top-level comment on the same meme. You can't reply to a reply; the reply box in the UI targets the top-level comment instead.
- **Notifications:** a mention only counts when the text matches `@nickname#tag` exactly, and you never get notified about your own comments.
- **Login lockout:** after 5 wrong passwords for one user ID within 15 minutes, login for that ID returns 429 for 15 minutes, even with the right password. Other accounts are not affected. Malformed user IDs get a 401 and aren't counted.
- **Rate limit:** 50 register and login requests per IP per 15 minutes.

## Troubleshooting

- **`npm start` fails with "node:sqlite" or a syntax error:** your Node version is too old. Run `node -v` and upgrade to 22.13 or newer.
- **Node prints "ExperimentalWarning: SQLite is an experimental feature":** this is expected on Node 22 and harmless.
- **`npm install` fails on sharp:** upgrade npm and retry. sharp needs a prebuilt binary for your OS and CPU, which current npm installs fetch automatically.
- **Port 3000 already in use:** start on another port (see "Changing the port").
- **Upload rejected with "Pick an image":** only jpg, png, gif and webp files up to 5 MB are accepted.
- **Upload rejected with "not a valid image":** the file's content isn't an image, even if its extension or type says it is.
- **Notification bell is empty:** it only lists replies to your comments and `@mentions` of your exact `nickname#tag`. The badge counts items newer than the last time you opened the panel.
- **Dark mode doesn't stick:** the choice is saved in the browser's local storage. Private windows and blocked storage reset it on every visit.
- **"Too many failed attempts" on login:** wait 15 minutes. The lock is stored in the database, so restarting the server doesn't clear it.
- **"Too many attempts, try again in 15 minutes":** the per-IP rate limit was hit. Wait, or raise `AUTH_RATE_LIMIT` for local testing.

## Known limits

This is built for an internal trial. Before exposing it outside the office, add:

- Reporting: users can't flag content for an admin to review yet
- Password reset (no email is collected, so a forgotten password means a lost account)
- A "log out everywhere" option, which needs a password-change endpoint first
- HTTPS. The session cookie is not marked `Secure` yet, so it only works safely over HTTPS
- Rate limits are per process: login lockout is shared through the database, but the per-IP rate limit isn't, so with several server instances each one allows its own quota
- Notifications show only the newest 30; older ones drop off the panel
- Registration reveals whether a user ID is taken (the response says so). Rate limiting slows bulk probing but doesn't prevent it
- An attacker can lock a known user ID by failing 5 times. The account owner waits 15 minutes
- Videos: a post can include a short video (up to 30 seconds, 25 MB). ffmpeg re-encodes it to MP4. The Docker image includes ffmpeg; without it, video is turned off.
- Custom emoji names are first come, first served, and an emoji can be deleted by its author at any time, which also removes the reactions that used it
- Deleted IDs can be reused. SQLite reuses the highest ID after a delete. Permissions and the same-meme reply check still apply to each row, so a stale link can't cross posts, but a very old link could point at a new item
