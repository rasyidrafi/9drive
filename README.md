![9Drive cover](https://i.ibb.co.com/35BySv1C/image.png)

<h1 align="center">9Drive</h1>

<p align="center">
  <b>All your free cloud storage, in one drive.</b><br />
  Connect several Google Drive accounts and S3 buckets, then use them as one self-hosted file manager.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: Apache 2.0" src="https://img.shields.io/badge/license-Apache%202.0-4f46e5" /></a>
  <img alt="Node.js 24+" src="https://img.shields.io/badge/node-24%2B-339933?logo=node.js&logoColor=white" />
  <img alt="MySQL 8+" src="https://img.shields.io/badge/mysql-8%2B-4479A1?logo=mysql&logoColor=white" />
  <img alt="Docker ready" src="https://img.shields.io/badge/docker-ready-2496ED?logo=docker&logoColor=white" />
  <a href="https://9drive.zenhosta.com"><img alt="Live preview" src="https://img.shields.io/badge/live-preview-6366f1" /></a>
</p>

<p align="center">
  <a href="docs/media/9drive-trailer.mp4">
    <img src="docs/media/9drive-trailer.gif" alt="9Drive trailer: storage meters merge into one 380 GB drive, then the real dashboard connects accounts, routes uploads and shares a file" width="100%" />
  </a>
  <br />
  <sub>▶ 32-second trailer. Click it to open the full-quality MP4 (<code>docs/media/9drive-trailer.mp4</code>).</sub>
</p>

---

## Why 9Drive?

Every Google account comes with 15 GB of free storage. If you have a few accounts, you have plenty of space, but it's split up, and one account always fills up first.

9Drive joins them together. Connect your Google Drive accounts (and any S3-compatible bucket), and you get:

- 📦 **One storage pool.** See the combined quota of every connected account on one dashboard.
- 🧭 **Uploads that pick the right account.** Each file goes to an account that has enough room. You choose the rule: most free space, round-robin, or your own priority order.
- 🗂️ **A normal file manager.** Folders, search, list and grid views, previews, rename, move, and bulk actions.
- 🔗 **Sharing that works.** Public links with a built-in viewer, embeds, and invites for files and folders.
- 🔌 **An upload API.** Send files from scripts or CI with an API key.
- 🏠 **Your own server.** Files stream straight through your backend to your storage. Nothing is written to the server's disk.

Try the live preview at **[9drive.zenhosta.com](https://9drive.zenhosta.com)**.

## Screenshots

> The screenshots and trailer use made-up demo accounts and files.

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/all-files.webp" alt="All Files page with folders and a file list" /><br /><sub><b>All Files</b>: folders with custom icons and colours, plus every file across your accounts.</sub></td>
    <td width="50%"><img src="docs/screenshots/quota.webp" alt="Quota Tracker with total storage and upload routing" /><br /><sub><b>Quota Tracker</b>: combined storage and the upload routing order.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/context-menu.webp" alt="Right-click menu on a file" /><br /><sub><b>Right-click menu</b>: preview, download, rename, move, share, invite.</sub></td>
    <td><img src="docs/screenshots/public-file.webp" alt="Public shared file viewer" /><br /><sub><b>Public link</b>: anyone with the link can view or download the file.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/all-files-dark.webp" alt="All Files page in dark mode" /><br /><sub><b>Dark mode</b>, one click from the header.</sub></td>
    <td><img src="docs/screenshots/all-files-grid.webp" alt="All Files page in grid view" /><br /><sub><b>Grid view</b> for browsing visually.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/shared.webp" alt="Shared page with invites" /><br /><sub><b>Shared</b>: what you shared, who accepted, and what was shared with you.</sub></td>
    <td><img src="docs/screenshots/settings.webp" alt="Settings page with connected storage accounts" /><br /><sub><b>Settings</b>: connect Google Drive or S3 and manage the Google OAuth credentials.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/api.webp" alt="API Management page" /><br /><sub><b>API Keys</b>: create keys and copy ready-made upload examples.</sub></td>
    <td><img src="docs/screenshots/activity.webp" alt="Activity Log page" /><br /><sub><b>Activity Log</b>: a trail of uploads, shares, and changes.</sub></td>
  </tr>
</table>

<p align="center"><img src="docs/screenshots/mobile.webp" alt="9Drive on a phone" width="280" /><br /><sub>It works on phones too, and can be installed as a PWA.</sub></p>

## Features

**Storage**
- Google Drive and S3-compatible storage in one dashboard. S3 works with AWS S3, Cloudflare R2, MinIO, Wasabi, Backblaze B2, or any custom endpoint.
- Combined quota summary plus a per-account Quota Tracker.
- Upload routing policies: *most available*, *round-robin*, or *priority order*.
- Google Drive uploads land in a root folder called `9drive`. A manual **Sync Drive** button brings changes you made in Google Drive back into 9Drive.

**Files**
- Upload by streaming, with a progress panel in the bottom-right corner.
- Virtual folders, which you can nest, colour, and give icons.
- Header search with filters for type, account, size, and date.
- Preview images, videos, PDFs, and Office files. Download, rename, move, delete, recycle bin.

**Sharing and teamwork**
- Public share links with a viewer and an embed mode.
- Invite people to a file or folder as a viewer or editor.
- Activity log.

**For developers**
- An external upload API at `POST /api/v1/uploads` with API keys. Keys are shown once, stored hashed, track when they were last used, and can be revoked.
- In-app API docs with cURL and JavaScript examples.

**Accounts and admin**
- Email/password sign-up (optional reCAPTCHA) or **Continue with Google**, which connects your first Drive automatically.
- Google OAuth credentials can be set in **Settings**. No `.env` editing needed.
- Backup/restore and one-click updates from Settings (for PM2 setups).
- The first account is the **admin**. Only the admin sees and can use Google credentials, updates, and backup/restore. Set `ALLOW_REGISTRATION=false` to stop new sign-ups, and change roles with `npm run user:set-role -- <email> <admin|user>`. On an existing install, the oldest account becomes the admin when you update.

## Gallery and favorites

Gallery displays your active photos and videos across folders. Filter by name or `YYYY-MM-DD`, choose a density and sort order, or select up to 100 items to favorite, organize into albums or send to Trash. Deleting an album never deletes its files. **Starred** syncs through your account and includes non-media files too. Old browser-only stars are imported when you open My drive or Starred in that browser.

New supported S3 and multipart image uploads are dated from EXIF when available. Existing photos are indexed as thumbnails are generated; refresh to see changes to their order. Capture timestamps without an offset are treated as UTC. Missing or invalid dates fall back to the upload date. The index does not collect GPS data or identify people.

Compose provisions a media worker for image and video thumbnails. The backend stores validated WebP derivatives under `MEDIA_OUTPUT_DIR` on a private persistent volume. Only the authenticated owner of an active file can read a thumbnail. A missing derivative promotes a background job and returns HTTP 202; disabled or unsupported formats use type artwork. Never expose the volume publicly. The built-in worker samples composited animation frames and seeks video keyframes using a bounded, pipe-only libav helper. It ranks previews locally and publishes one static WebP. External workers choose their own poster; no second renderer checks its visual quality. No AI models or provider credentials are needed.

**Thumbnail editing.** In a private photo or video preview, choose **Reposition thumbnail** in the top toolbar. Drag the frame or use the arrow keys (Shift for larger steps). Desktop and mobile preview the same normalized position with different tile ratios. **Reset** centers the frame; **Cancel** leaves the stored position unchanged. Only the displayed portion of the thumbnail changes, not the original file or the cached WebP.

For video, pause on a frame and use **Use this frame as thumbnail** in the right-click menu or playback settings. The preview is local when the browser allows canvas access. The server receives only the timestamp and position. The video rendition worker stages the original, extracts the frame, then publishes the 384px thumbnail and 1280px poster (maximum edges) together. Until publication, including on failure, the last successful choice remains available. **Restore automatic thumbnail** cancels a pending choice, clears the override and centers the automatic thumbnail. Shared viewers see the resulting poster but cannot edit it. Google Drive embeds cannot supply the current frame; switch to the 9Drive player first.

Apply migration `20270105000000_thumbnail_settings` before starting the rebuilt API and video rendition worker. Frame extraction requires a running video rendition worker with `RENDITION_ROOT` and access to the original. Active manual derivatives are stored in MySQL (`thumbnail_overrides`), separately from the automatic media cache. Include them in database capacity planning and backups. The owner-only `GET` and `PUT /files/:id/thumbnail-settings` use `x` and `y` in [0, 1]. Omit `timestampMs` to reposition, send a nonnegative millisecond value to enqueue a frame, or send `null` to restore. Poll GET for `pending`, `ready`, or `failed`.

Compose builds the helper automatically. For a local Linux worker or backend tests, install FFmpeg (including ffprobe), a C compiler, pkg-config and development headers for libavformat, libavcodec, libavutil and libswscale. From `backend/`, run `sh native/build.sh "$PWD/node_modules/.bin/9drive-video"` after `npm ci`; npm scripts add that directory to `PATH`. The sampler under `src/modules/media-frames/` exposes ordered RGBA frames and normalized presentation positions independently of poster encoding. The renderer uses a 384px edge. AI face analysis can request up to 1536px.

The timeline renders only nearby rows, even when a single day contains thousands of photos. Deep refreshes normally recheck up to 480 items and reuse the rest. Changes on another device outside that window can require reopening Gallery. Loaded metadata still grows with scroll depth.

## Quick start

Pick the option that suits you. Docker is the easiest.

### Option A: Docker (recommended)

You only need Docker. MySQL is included.

```bash
git clone https://github.com/zenhosta/9drive.git
cd 9drive
cp .env.docker.example .env      # Windows PowerShell: Copy-Item .env.docker.example .env
# open .env and set JWT_ACCESS_SECRET and TOKEN_ENCRYPTION_KEY to long random strings
docker compose up -d --build
```

Then open **http://localhost:5173** and create an account. 🎉

What happens behind the scenes:
- The backend runs the database migrations on every start, so updating an existing install keeps your data.
- If `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env` are real values, the Google config is saved automatically. If they are blank, the app still starts and you can add them later in **Settings → Google Credentials**.

| Service  | URL                                            |
| -------- | ---------------------------------------------- |
| Frontend | http://localhost:5173                          |
| Backend  | http://localhost:4000                          |
| MySQL    | internal to the Docker network (not published) |

By default the frontend and backend ports only listen on `127.0.0.1`, so other machines on your network can't reach them. To expose them directly, set `BIND_ADDRESS=0.0.0.0` in `.env`. On a server, prefer keeping the default and putting an HTTPS reverse proxy in front.

<details>
<summary><b>Useful Docker commands</b></summary>

```bash
docker compose logs -f backend      # backend logs (also: frontend, mysql)
docker compose exec backend npm run seed:google-config   # re-save Google OAuth config from .env
docker compose exec backend npm run drive:revoke-public -- --dry-run   # list Drive files older versions made publicly editable
docker compose exec backend npm run drive:revoke-public  # remove that public edit access (add -- --all to also remove view-only public links)
docker compose down                 # stop
docker compose down -v              # stop and delete the database volume
docker compose exec backend npm run user:set-role -- you@example.com admin   # make an account the admin
```

</details>

### Option B: Run locally (for development)

You need **Node.js 24+**, **npm**, and **MySQL 8+** running on your machine.

**1. Run the setup script.** It writes `backend/.env` and `frontend/.env` with secure random keys, installs dependencies, and generates the Prisma client.

```bash
# Linux / macOS
bash ./setup.sh
```

```powershell
# Windows (PowerShell, from the project folder)
powershell -ExecutionPolicy Bypass -File .\setup.ps1
```

Enter your MySQL URL when asked (default `mysql://root@localhost:3306/9drive`). You can leave the Google credentials empty for now.

**2. Create the tables and start both apps** in two terminals:

```bash
cd backend
npm run prisma:migrate
npm run dev          # http://localhost:4000
```

```bash
cd frontend
npm run dev          # http://localhost:5173
```

<details>
<summary><b>Prefer to set things up by hand?</b></summary>

```bash
cd backend && npm install
cd ../frontend && npm install
mysql -u root -e "CREATE DATABASE IF NOT EXISTS 9drive;"
```

Create `backend/.env`:

```env
DATABASE_URL="mysql://root@localhost:3306/9drive"
APP_PORT=4000
FRONTEND_URL="http://localhost:5173"
JWT_ACCESS_SECRET="change-this-jwt-secret-at-least-32-chars"
TOKEN_ENCRYPTION_KEY="change-this-encryption-key-32bytes!"
ACCESS_TOKEN_TTL_SECONDS=900
REFRESH_TOKEN_TTL_DAYS=30
MAX_UPLOAD_BYTES=5368709120
RECAPTCHA_SECRET_KEY=""

# Only read by `npm run seed:google-config`, which stores them encrypted in the database.
GOOGLE_CLIENT_ID=""
GOOGLE_CLIENT_SECRET=""
GOOGLE_REDIRECT_URI="http://localhost:4000/connected-accounts/google/callback"
```

Create `frontend/.env`:

```env
VITE_API_URL=http://localhost:4000
VITE_RECAPTCHA_SITE_KEY=
```

Then run `npm run prisma:migrate` in `backend/` and start both dev servers as shown above.

</details>

### Your first five minutes

1. Open http://localhost:5173 and **register**, or use **Continue with Google** (this connects your first Drive automatically).
2. Go to **Settings → Connect Drive** to add more Google accounts, or **Connect S3** to add a bucket.
3. Open **Quota Tracker** to see your combined storage and choose an upload routing mode.
4. Go to **All Files**, create a folder, and upload something. Watch the progress panel in the corner.
5. Right-click the file and choose **Share Link**, then open the link in a private window.

## Connecting Google Drive

Google sign-in and Drive access need a free OAuth client from **Google Cloud Console** (not Google Search Console). It takes about 10 minutes, once.

<details>
<summary><b>Step-by-step Google Cloud setup</b></summary>

1. **Create or pick a project** at https://console.cloud.google.com/. The OAuth client and the Drive API must be in the same project.
2. **Enable the Google Drive API**: *APIs & Services → Library → Google Drive API → Enable*. It can take a few minutes to take effect.
3. **Configure the OAuth consent screen**: *APIs & Services → OAuth consent screen*.
   - User type: **External**. Fill in the app name, support email, and developer contact email.
   - Add these scopes:
     ```txt
     https://www.googleapis.com/auth/drive
     https://www.googleapis.com/auth/userinfo.email
     https://www.googleapis.com/auth/userinfo.profile
     ```
     Full Drive access is needed so that Google sign-in can connect the first Drive and so that files you add to the `9drive` folder by hand can be synced.
   - While the app is in **Testing**, add every Google account you'll use under **Test users**.
4. **Create the OAuth client**: *APIs & Services → Credentials → Create Credentials → OAuth client ID → Web application*.
   - Authorized JavaScript origin: `http://localhost:5173`
   - Authorized redirect URI: `http://localhost:4000/connected-accounts/google/callback`
   - Copy the **Client ID** and **Client Secret**.
5. **Give the credentials to 9Drive.** Either way works:
   - **In the app (easiest):** log in, open **Settings → Google Credentials**, paste the Client ID, Client Secret, and Redirect URI, then click **Save Configuration**.
   - **From the command line:** put `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REDIRECT_URI` in `backend/.env` and run `cd backend && npm run seed:google-config`. With Docker, use `docker compose exec backend npm run seed:google-config`.

Either way, the credentials are encrypted and stored in MySQL as one global config. Google sign-in uses it too.

</details>

## Configuration

<details>
<summary><b>Backend environment variables</b> (<code>backend/.env</code>)</summary>

| Variable | What it does |
| --- | --- |
| `DATABASE_URL` | MySQL connection string. |
| `APP_PORT` | Backend port (default `4000`). |
| `FRONTEND_URL` | The frontend's URL. CORS only allows this origin. |
| `JWT_ACCESS_SECRET` | Secret for signing access tokens. At least 32 characters, random. |
| `TOKEN_ENCRYPTION_KEY` | Key for encrypting Google tokens and S3 credentials. At least 32 characters, random. |
| `ACCESS_TOKEN_TTL_SECONDS` | Access token lifetime (default `900`). |
| `REFRESH_TOKEN_TTL_DAYS` | Refresh token lifetime (default `30`). |
| `MAX_UPLOAD_BYTES` | Largest allowed upload (default 5 GB). |
| `RECAPTCHA_SECRET_KEY` | Optional. Turns on captcha for sign-up, together with the frontend site key. |
| `ALLOW_REGISTRATION` | `true` (default) lets anyone create an account. Set `false` to block new sign-ups, including first-time Google sign-ins. The first account on a fresh install can always be created. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_REDIRECT_URI` | Only read by the seed command. The app reads the encrypted copy from the database. |

</details>

<details>
<summary><b>Frontend environment variables</b> (<code>frontend/.env</code>)</summary>

| Variable | What it does |
| --- | --- |
| `VITE_API_URL` | Backend URL. Vite bakes it in at build time, so **rebuild the frontend after changing it**. |
| `VITE_RECAPTCHA_SITE_KEY` | Optional reCAPTCHA site key. Leave it empty to turn captcha off. Also baked in at build time. |

Captcha only turns on when **both** `VITE_RECAPTCHA_SITE_KEY` and `RECAPTCHA_SECRET_KEY` are set.

</details>

## Deploying to a server

<details>
<summary><b>VPS with Docker, step by step</b></summary>

1. **Install Docker** (Ubuntu/Debian):
   ```bash
   sudo apt update
   sudo apt install -y docker.io docker-compose
   sudo systemctl enable --now docker
   ```
2. **Clone and configure:**
   ```bash
   git clone https://github.com/zenhosta/9drive.git
   cd 9drive
   cp .env.docker.example .env
   nano .env
   ```
   - `FRONTEND_URL`: your public frontend URL, e.g. `https://9drive.yourdomain.com`
   - `VITE_API_URL`: your public backend URL, e.g. `https://api.9drive.yourdomain.com`
   - `GOOGLE_REDIRECT_URI`: e.g. `https://api.9drive.yourdomain.com/connected-accounts/google/callback`
   - Strong random values for `JWT_ACCESS_SECRET` and `TOKEN_ENCRYPTION_KEY`
   - Your `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`
3. **Start it:** `docker compose up -d --build`
4. **Update Google Cloud Console:** add your frontend URL under *Authorized JavaScript origins* and your redirect URI under *Authorized redirect URIs*.

Production tips:
- Put the frontend and backend behind an HTTPS reverse proxy running on the host. Ports `4000` and `5173` listen on `127.0.0.1` only by default, so point the proxy at `http://127.0.0.1:5173` and `http://127.0.0.1:4000`. If you can't run a proxy on the host, set `BIND_ADDRESS=0.0.0.0` in `.env`.
- Don't expose the MySQL port to the internet.
- Rebuild the frontend whenever `VITE_API_URL` or `VITE_RECAPTCHA_SITE_KEY` changes.
- Publish the OAuth consent screen when you're ready. Google may ask to verify public apps.

</details>

<details>
<summary><b>Without Docker</b></summary>

```bash
cd backend
npm run build
npm run start:deploy     # = prisma migrate deploy + start the server
```

```bash
cd frontend
npm run build            # serve frontend/dist with any static web server
```

`prisma migrate deploy` never resets data. If Prisma reports migration drift, stop and repair the migration history first. **Never run `prisma migrate reset` in production.**

</details>

<details>
<summary><b>One-click updates (PM2 setups)</b></summary>

On a VPS where the backend runs under PM2, **Settings** has an update button and a live log viewer. When you press it, the backend runs `update.sh` from the project root. If that file doesn't exist, it falls back to `git pull`.

A typical `update.sh` does the same as these manual commands:

```bash
git reset --hard
git pull origin main
cd backend && npm install && npx prisma generate && npm run build && npx prisma migrate deploy
cd ../frontend && npm install && npm run build
pm2 restart 9drive-backend
```

</details>

## External image workers

**Off by default.** The storage pool, file operations, sharing, Trash and Gallery need neither a classifier nor Redis. To opt in, set `AI_ENABLED=true` in the Compose environment and rebuild **both** services. See [core and optional AI](docs/core-and-ai.md) for local builds, deployment, module boundaries and how to disable processing without deleting worker data.

An administrator can enable processing for **their own files only**. In **Settings → Administration → Machine learning**, approve 1–32 worker capabilities, then enroll from the worker host within 15 minutes. Use the [worker quick start](worker/README.md) and [HTTP protocol](contracts/worker/v1/PROTOCOL.md) or [OpenAPI contract](contracts/worker/v1/openapi.json). Start with a test image. Previews leave the server when an authorized worker pulls a job; only use trusted hosts. Any of your active workers approved for OCR, captioning, classification or object detection can claim that task regardless of model. Image embeddings and face analysis require the exact model and revision.

Animated GIF and WebP use all image tasks. Local workers receive up to four distinct frames per job; captioning and managed cloud classification receive one representative frame. **Video is disabled by default.** Setting `VIDEO_FACE_ANALYSIS_ENABLED=true` permits only `face.analysis` on MP4, QuickTime and WebM, with additional video and biometric consent. Its per-face embeddings are for People, never semantic video search. Sampling is sparse and can miss brief appearances. Run `bash e2e/run.sh visual` for an isolated end-to-end check.

Automatic processing is **off by default**. Opt in separately for [future uploads](docs/core-and-ai.md#upload-processing-and-consent) and for face analysis. Inspect individual images in File details, cancel queued jobs, reprocess terminal jobs or delete stored results without deleting the image.

Workers only need outbound HTTPS to your 9Drive origin (`/api/worker/v1` behind nginx). No SSH server, new DNS name, inbound worker port, provider key, MySQL or Redis access is needed. Each private WebP is bounded to 1536 px for OCR and faces or 384 px for other tasks. Unsupported/oversize inputs can fail. All six tasks store validated outputs in MySQL `ai_jobs.result`: classification labels, image embeddings, face boxes and biometric vectors, object detections, OCR text and captions. Job lists return classification labels only. A separate [opt-in private Qdrant index](docs/vector-index.md) supports owner-only image and face similarity, not identity matching. [Private People groups](docs/people.md) add separately consented manual corrections and optional calibrated grouping. Trash does not erase outputs. Pausing or revoking stops future access; it cannot erase a preview already delivered. Permanently deleting a file cascades its jobs and results.

MySQL holds the durable queue and results. Claims recover expired leases even without Redis. For optional cross-process wakeups and proactive expiry maintenance, use the [private Redis override](docs/core-and-ai.md) instead of the old `--profile ai`. After a crash a lease lasts at most 120 seconds from its last renewal; expired jobs can remain marked leased until a matching claim or maintenance pass. Retries after 5s and 10s are bounded to three attempts. Backfill is resumable while the page is open; starting over is safe because a file/profile pair is unique.

## Resuming browser uploads

S3-compatible uploads over 16 MiB use multipart transfers (normally 8 MiB per part). The provider must support creating, uploading, completing and aborting multipart uploads and listing unfinished uploads for cleanup. Smaller S3 uploads retry as a whole; Google Drive continues using 5 MiB chunks.

After a connection failure choose **Retry**. After a reload, sign in with the same account in the same browser and reselect the original file and destination. On HTTPS or localhost, the browser keeps a per-user checkpoint for 24 hours when local storage and Web Crypto are available. It does not save the file contents. Resume checks the file fingerprint and asks the server which bytes were accepted. Losing the checkpoint can require starting over. Discard cancels the multipart session; a server sweep tries to abort up to 25 sessions inactive for 48 hours every 15 minutes. Failed cleanup is retried. Keep the bucket accessible until cleanup completes.

## Health and verification

Use `GET /health` for liveness and `/ready` for database readiness (HTTP 503 on failure, one-second probe deadline). Through the frontend proxy prefix these paths with `/api`. Administrators can open **Settings → Administration → System health** and choose **Check health**. `/system/health` reports per-process counters, recent redacted server errors with request IDs and a cached summary of up to 500 recently updated connected accounts. Quota data older than 15 minutes is stale; the check does not contact storage providers. Counters and recent errors reset on restart. This is not an external alerting service.

Application CI runs on hosted runners. To reproduce it, use `scripts/verify.sh` in a clean checkout with Node 24, npm and the native worker prerequisites above (it reinstalls dependencies). With Docker Compose v2, `e2e/run.sh` builds isolated Chromium, MySQL and emulated S3 fixtures and removes them after testing. For optional image worker coverage run `scripts/verify.sh ai` (also needs Python 3.10+) and `e2e/run.sh ai`. Use `e2e/run.sh vector` to also exercise Qdrant recovery, or `e2e/run.sh people` to include grouping and feedback. Run `backend/benchmarks/run-gallery-benchmark.sh` separately for the synthetic 100,000-item MySQL benchmark. No production accounts or data are needed.

## Upload API

Create a key under **API Keys** in the app, then send files as `multipart/form-data`. Each upload is routed using the same rules as the dashboard.

```bash
curl -X POST "http://localhost:4000/api/v1/uploads" \
  -H "Authorization: Bearer 9d_live_xxx" \
  -F 'filesMeta=[{"fieldName":"file-0","fileName":"hello.txt","mimeType":"text/plain","sizeBytes":"12"}]' \
  -F "file-0=@hello.txt;type=text/plain"
```

`filesMeta` must come **before** the files. It's a JSON array of `{ fieldName, fileName, mimeType, sizeBytes, folderId? }`, and each `fieldName` matches a file field (`file-0`, `file-1`, …).

<details>
<summary><b>Full REST API overview</b></summary>

Authenticated routes expect `Authorization: Bearer <accessToken>`.

```txt
Health        GET  /health

Auth          POST /auth/register · POST /auth/login · POST /auth/refresh · POST /auth/logout · GET /auth/me
              GET  /auth/google/url · GET /auth/google/callback · POST /auth/google/exchange

Accounts      GET  /connected-accounts · DELETE /connected-accounts/:id · POST /connected-accounts/:id/sync-quota
              GET  /connected-accounts/google/connect-url · GET /connected-accounts/google/callback
              POST /connected-accounts/s3

Storage       GET  /storage/summary · GET /storage/breakdown
              GET  /storage/routing-policy · PATCH /storage/routing-policy

Folders       GET  /folders?parentId=<id> · GET /folders?all=1 · GET /folders/recent?limit=4
              POST /folders · PATCH /folders/:id · DELETE /folders/:id

Files         GET  /files · /files?folderId=<id> · /files?q=<search> · GET /files/:id · GET /files/trash
              PATCH /files/:id · PATCH /files/batch · DELETE /files/:id · DELETE /files/batch
              POST /files/batch/restore · DELETE /files/batch/permanent · POST /files/batch-download
              POST /files/sync-google · GET /files/shared-links
              POST /files/:id/share · DELETE /files/:id/share · POST /files/:id/public-permission
              POST /files/:id/preview-token · GET /files/:id/view-url · GET /files/:id/download
              GET  /files/preview/:token

Uploads       POST /uploads
              POST /uploads/resumable/init · PUT /uploads/resumable/chunk/:id · GET /uploads/resumable/status/:id

Invites       GET /invites · POST /invites · DELETE /invites/:id
API keys      GET /api-keys · POST /api-keys · DELETE /api-keys/:id
Activity      GET /audit-logs
Public files  GET /public/files/:token · GET /public/files/:token/download · GET /public/files/:token/preview
External API  POST /api/v1/uploads   (API key with the files:upload scope)
```

`GET /files?limit=100&sort=newest` returns `{ files, total, nextCursor }`. Use a limit of 1–200 and `newest`, `oldest` or `name`. Pass `nextCursor` as `cursor` with the same filters and sort until it is null. Restart from the first page on `INVALID_CURSOR`. Omitting both `limit` and `cursor` retains the unpaged response.

- `starred=1` restricts results to favorites. `fileId` looks up a single file within the current filters. `idsOnly=1` returns `{ ids }` across all matching pages for explicit bulk selection. `folderCounts=1` adds active file counts by folder on the first root page.
- `startDate` is inclusive and `endDate` exclusive. The UI converts local calendar days to ISO timestamps, ending at midnight after the last selected day.
- Google sync respects explicit virtual moves, including moves to root. A file sent to Trash stays hidden from enabled shares until restored. Only deletions recorded by sync as provider absences can reactivate automatically on rediscovery. Existing Google placements and deletions are preserved on migration.

</details>

## Troubleshooting

<details>
<summary><b>"Google Drive API has not been used in project … or it is disabled"</b></summary>

Enable the Google Drive API in the **same** Cloud project as your OAuth client (*APIs & Services → Library*), then wait a few minutes.

</details>

<details>
<summary><b>"Access blocked … Error 403: access_denied"</b></summary>

Your consent screen is in **Testing** mode. Add the Google account under *OAuth consent screen → Test users*.

</details>

<details>
<summary><b>Prisma client generation fails on Windows</b></summary>

A running Node process is locking the file. Stop the backend and frontend dev servers, then run `npx prisma generate` in `backend/`.

</details>

<details>
<summary><b>The frontend still calls the old API URL</b></summary>

Vite bakes `VITE_API_URL` into the build. Rebuild the frontend, or with Docker run `docker compose up -d --build`.

</details>

## Security

- Uploads stream through the backend straight to Google Drive or S3. Original uploads are not staged on server disk. Automatic thumbnails use the private persistent volume described above; selected video frames are stored in MySQL.
- Google tokens and S3 credentials are encrypted in MySQL. App refresh tokens, API keys, preview tokens, and auth-handoff tokens are stored only as hashes.
- CORS only allows `FRONTEND_URL`.
- Never commit `.env` files or share `TOKEN_ENCRYPTION_KEY`, `JWT_ACCESS_SECRET`, `RECAPTCHA_SECRET_KEY`, OAuth client secrets, or raw share links you want to keep private.

## Project structure

```txt
backend/    Express 5 + TypeScript API, Prisma (MySQL), Google Drive and S3 integrations
frontend/   React 19 + Vite + Tailwind CSS 4 app (installable PWA)
docs/       README screenshots and trailer
```

Build checks: `cd backend && npm run build` and `cd frontend && npm run build`.

## Star history

[![Star History Chart](https://star-history.dera.page/svg?repos=zenhosta/9drive&type=Date)](https://star-history.dera.page/#zenhosta/9drive&type=Date)

## License

Copyright 2026 Zenhosta

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE) for details.

### File compression workers

**Settings → Compression** configures the active owner's image/video jobs. Compression is separate from thumbnails and optional AI. Automatic uploads are opt-in, and replacement defaults to explicit review. There is no copy mode. Successful replacement changes what existing links to that 9Drive file deliver and schedules permanent retirement of the former object. Do not use a library without a backup to test this.

The Compose compressor advertises images by default; `COMPRESSION_VIDEO_ENABLED=false` keeps video jobs waiting for an external worker. An admin can register an external compression worker from the same screen. Grant only the required tasks. An external worker receives original content and can influence the replacement. Technical validation cannot guarantee that edits are semantically equivalent.

For an external, video-only instance, build the independent core worker from this checkout. Store its one-time token in a private file readable by UID 10001. Use an HTTPS endpoint; plaintext is permitted only on loopback or the internal `backend` service. Keep the token out of the URL and command line.

```sh
docker build --build-arg AI_ENABLED=false -t nine-compressor ./backend
docker run --rm --read-only --user 10001:10001 --cap-drop ALL \
  --security-opt no-new-privileges --pids-limit 128 --cpus 2 --memory 6g \
  --tmpfs /tmp:size=4g,uid=10001,gid=10001,mode=0700 \
  --mount type=bind,src="$PWD/compressor.token",dst=/run/secrets/compressor,readonly \
  -e COMPRESSION_WORKER_TOKEN_FILE=/run/secrets/compressor \
  -e COMPRESSION_API_URL=https://drive.example.com/api/compression-worker/v1 \
  -e COMPRESSION_IMAGE_ENABLED=false -e COMPRESSION_VIDEO_ENABLED=true \
  --entrypoint node nine-compressor dist/scripts/compression-worker.js
```

Use the direct Node entrypoint for external tokens. The Compose wrapper is for auto-provisioned internal credentials only. Size scratch space for input plus output and encoding overhead. FFmpeg/ffprobe and Sharp ship in the image. Unsupported inputs are not converted by dropping tracks or lowering resolution. The current profile targets WebP and fast-start H.264 MP4; AAC is copied. See `backend/tests/compression-integration.test.ts` for an external video simulation with the actual client, encoder, scoped HTTP and MySQL. It requires a migrated, disposable, empty `compression_verify` database on loopback via `COMPRESSION_TEST_DATABASE_URL`. Never point tests at live storage or a deployment database.
