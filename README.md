# SignTranslate

SignTranslate is a single-repository web application for real-time ASL fingerspelling translation. The browser owns webcam access and sends JPEG frames to a local FastAPI service. FastAPI runs the existing MediaPipe hand detector and the existing 28-class Keras model; no retraining or separate frontend project is required.

Registered users can record their live translation sessions, save the finalized translation together with the recorded video to MongoDB/GridFS, and replay their history from a personal dashboard.

## Supported classes

The preserved model supports:

- `A` through `Z`
- `next` as a commit/advance control signal
- `space` as a word-spacing signal

## Features

- **Live translation** — existing camera, MediaPipe landmark, and Keras prediction pipeline (unchanged).
- **Accounts** — username/password registration and login with Argon2id password hashes and JWT access tokens.
- **Session persistence** — finalized translations + recorded WebM/MP4 video stored as session metadata and GridFS files.
- **Dashboard** — welcome card, verified connection status, and a reverse-chronological session timeline with inline video replay.
- **Authorization** — every session/video route is protected; ownership is enforced at the database query level.

## Prerequisites

- Python 3.11 (the repository virtual environment uses 3.11)
- MongoDB 6+ running locally or reachable over the network (async GridFS via PyMongo)
- A modern browser with `getUserMedia` and `MediaRecorder` (Chrome/Edge/Firefox; Safari records MP4 where supported)

## Local setup

From the repository root:

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
```

### Configure the environment

Copy the example configuration and set a strong JWT signing key:

```powershell
Copy-Item .env.example .env
python -c "import secrets; print(secrets.token_urlsafe(48))"
```

Paste the generated value into `JWT_SECRET_KEY` inside `.env`. `.env` is ignored by git — never commit it.

| Variable | Purpose | Default |
| --- | --- | --- |
| `MONGODB_URI` | MongoDB connection string | `mongodb://localhost:27017` |
| `MONGODB_DATABASE` | Database name | `signtranslate` |
| `JWT_SECRET_KEY` | JWT signing key (**required in production**) | ephemeral random key (sessions reset on restart) |
| `JWT_ALGORITHM` | JWT algorithm | `HS256` |
| `ACCESS_TOKEN_EXPIRE_MINUTES` | Access-token lifetime | `30` |
| `MAX_VIDEO_UPLOAD_MB` | Maximum session recording upload size | `100` |
| `FRONTEND_ORIGIN` | Browser origin allowed by CORS | `http://localhost:8000` |
| `CORS_ORIGINS` | Comma-separated origin list (overrides `FRONTEND_ORIGIN`) | unset |
| `MAX_FRAME_BYTES` | `/predict` frame size limit | `5242880` |

### Start MongoDB

Local MongoDB (Windows service or manual process):

```powershell
mongod --dbpath "C:\data\db"
```

or with Docker:

```powershell
docker run --rm -p 27017:27017 mongo:7
```

The application creates its collections and indexes automatically on startup:

- `users` — unique index on `username`
- `sessions` — index on `user_id`, compound index on `(user_id, created_at desc)`
- `fs.files` / `fs.chunks` — managed by GridFS (255 KiB chunks)

### Run the application

```powershell
python -m uvicorn backend.main:app --host 127.0.0.1 --port 8000
```

The first startup loads TensorFlow and the local MediaPipe hand landmarker, so allow a short initialization period before `/health` becomes available. If MongoDB is unreachable, the API still starts and the auth/session routes answer `503` until the database recovers.

Open [http://127.0.0.1:8000](http://127.0.0.1:8000) in a browser. The FastAPI process serves both the API and the `UI` directory; the root URL serves the entry router (`UI/index.html`), which sends signed-in visitors to `/dashboard.html` and everyone else to `/login.html` based on the stored `jwt_token`.

Camera access requires a secure browser context. `localhost` and `127.0.0.1` are treated as secure by modern browsers; a remote deployment must use HTTPS.

## Using the application

1. Open `http://127.0.0.1:8000/` — the entry router sends you to `/login.html` when there is no stored session, or to `/dashboard.html` when a `jwt_token` is present.
2. Create an account at `/register.html` (linked from the login page), then sign in. Successful login validates credentials against `POST /auth/login`, stores the JWT as `jwt_token`, and redirects to `/dashboard.html`.
3. From the dashboard choose **Start New Live Chat** to open the live translation page (`/live.html`), or review previous sessions and replay recorded videos.
4. On the live page, start the camera and sign as usual. Optionally set a session title, press **Start Recording**, then **Save Session** — the finalized sentence and the recording are stored. The SignTranslate logo returns you to `/dashboard.html`.
5. Opening `/dashboard.html` or `/live.html` directly without a valid, backend-validated token redirects back to the login page; the webcam interface never opens for unauthenticated visitors. `/index.html` is now the shared entry router.

Logout clears the stored token from `localStorage` and returns to the login page. Expired or invalid tokens are rejected by the API with `401`, and the frontend reacts by redirecting to the login page.

## Pages

| Page | Purpose |
| --- | --- |
| `/` (root) | Entry router: `/dashboard.html` when a `jwt_token` is stored, otherwise `/login.html` |
| `index.html` | Entry router (served at `/` and `/index.html`) |
| `login.html` | Sign in (validates any stored token against `/auth/me` before forwarding) |
| `register.html` | Create account |
| `dashboard.html` | Authenticated dashboard: welcome card, start live chat, session timeline, video replay |
| `live.html` | Live camera translation + session recording (existing workflow); reached from the dashboard and guarded by a frontend auth check |

## API

Health check (includes a database ping):

```powershell
Invoke-RestMethod http://127.0.0.1:8000/health
```

Prediction endpoint (PowerShell example using a saved JPEG):

```powershell
curl.exe -X POST -F "file=@sample-frame.jpg" http://127.0.0.1:8000/predict
```

`POST /predict` accepts a multipart field named `file` containing a JPEG or PNG image. The response shape is:

```json
{
  "prediction": "A",
  "confidence": 0.94,
  "landmarks_detected": true
}
```

With no detected hand, `prediction` is `null`, confidence is `0`, and `landmarks_detected` is `false`.

### Authentication endpoints

| Method | Route | Auth | Description |
| --- | --- | --- | --- |
| `POST` | `/auth/register` | — | Create an account (`{"username": ..., "password": ...}`) → `201 {"id", "username"}`; `409` duplicate; `422` invalid |
| `POST` | `/auth/login` | — | Exchange credentials → `200 {"access_token", "token_type", "user"}`; generic `401` on bad credentials; `429` when rate limited |
| `GET` | `/auth/me` | Bearer | Safe profile `{"id", "username", "created_at"}` |

Rules: usernames are 3–32 characters from `A-Z a-z 0-9 . _ -`; passwords are 8–128 characters. Passwords are hashed with Argon2id and never stored or returned in plaintext; JWT claims never contain passwords.

### Session endpoints (all require `Authorization: Bearer <token>`)

| Method | Route | Description |
| --- | --- | --- |
| `POST` | `/sessions/save` | `multipart/form-data`: `translation_text`, `video` (WebM/MP4), optional `title` → `201 {"id", "title", "translation_text", "video_id", "created_at", "has_video"}` |
| `GET` | `/sessions/history?limit=&skip=` | Current user's sessions, newest first → `{"sessions": [...], "total", "skip", "limit"}` (`limit` 1–100, `skip` 0–10000) |
| `GET` | `/sessions/video/{video_id}` | Streams the recording from GridFS with `Accept-Ranges`; `206` for range requests, `416` for unsatisfiable ranges, `404` for missing/foreign videos, `400` for malformed ids |

Errors: `400` empty/invalid input, `401` missing/expired token, `404` not found (including other users' videos), `413` over `MAX_VIDEO_UPLOAD_MB`, `415` unsupported video type, `429` auth rate limited, `503` database unavailable.

Example (PowerShell):

```powershell
$login = Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8000/auth/login `
    -ContentType "application/json" -Body '{"username":"me","password":"secret123"}'
$headers = @{ Authorization = "Bearer $($login.access_token)" }
Invoke-RestMethod -Uri http://127.0.0.1:8000/sessions/history -Headers $headers
```

## Prediction stability

The browser sends approximately 6–7 frames per second and permits only one prediction request at a time. A label must be seen in three consecutive frames at or above the minimum commit confidence before it becomes a stable sign.

Letters are committed once while they remain held, preventing a stream of identical frames from becoming repeated letters. A `next` signal is never written to the translation; it acts as a boundary and allows a repeated letter to be committed intentionally. A stable `space` adds one space. Low-confidence and no-hand responses remain visible but do not modify the translation.

Session recording uses the browser's `MediaRecorder` on the same camera stream; it does not change prediction behavior. The recorded clip is combined with the finalized sentence shown in the translation panel when **Save Session** is pressed.

## Security notes

- Secrets live in environment variables (`.env`, excluded from git); no credentials are hardcoded.
- Authentication endpoints are rate limited (10 attempts/minute per IP) and answer `429` with `Retry-After`.
- The access token is stored in `localStorage` for this milestone; requests send it as a Bearer header. This is exposed to XSS — the frontend renders all user-generated text with `textContent`, never `innerHTML`. Move to HttpOnly cookies (plus CSRF protection) if the deployment requires it.
- Use HTTPS in production; configure `FRONTEND_ORIGIN`/`CORS_ORIGINS` to the real frontend origin instead of the `*` default.
- Video access is verified against the `sessions` collection ownership before any GridFS bytes are streamed.

## Validation

Run the test suite:

```powershell
python -m unittest discover -s tests -v
```

- `tests/test_auth.py` — password hashing, JWT round-trip/expiry/tamper rejection, rate limiter (no external services).
- `tests/test_sessions_api.py` — full register→login→save→history→stream flow against a real MongoDB, Range support, ownership isolation, size limits, and index checks. It skips automatically when MongoDB is unreachable and uses a disposable `signtranslate_test` database.
- `tests/test_predictor.py` — original ASL inference regression tests.
- `tests/test_page_routing.py` — login-first root redirect, page serving, static assets, API routes vs. the catch-all static mount, and frontend guard wiring (no external services).

For the complete local smoke test, start Uvicorn and verify:

```powershell
Invoke-RestMethod http://127.0.0.1:8000/health
```

A blank image submitted to `/predict` should return `prediction: null`, confidence `0`, and `landmarks_detected: false`. A live browser camera test is still required for real hand detection, recording, and replay behavior because the repository does not contain a labelled hand-image fixture or a headless browser harness.

## Docker

Build and run locally after the native application has been validated:

```powershell
docker build -t signtranslate .
docker run --rm -p 8000:8000 -e MONGODB_URI=mongodb://host.docker.internal:27017 signtranslate
```

The image runs FastAPI on port 8000 and serves the same UI and model. Provide `MONGODB_URI`, `JWT_SECRET_KEY`, and the other variables from the configuration table as environment variables at runtime. Nginx and GCP deployment are intentionally not configured yet; they can be added after local and container validation.

## Project layout

```text
backend/
  config.py            # environment-backed settings (.env)
  database.py          # AsyncMongoClient + AsyncGridFSBucket lifecycle, indexes
  security.py          # Argon2id hashing, JWT issue/verify, get_current_user, rate limit
  main.py              # app factory, lifespan, CORS, routers, static UI
  routers/
    auth.py            # /auth/register, /auth/login, /auth/me
    sessions.py        # /sessions/save, /sessions/history, /sessions/video/{id}
  services/
    predictor.py       # existing MediaPipe + Keras inference
model/
  hand_sign_cnn1d_model.keras
  classes.txt
tests/
  test_auth.py
  test_sessions_api.py
  test_predictor.py
  test_page_routing.py
UI/
  index.html           # entry router: /dashboard.html or /login.html
  live.html            # live translation + session recording
  dashboard.html       # authenticated dashboard
  login.html           # sign in
  register.html        # create account
  api.js               # shared authenticated request layer
  app.js dashboard.js login.js register.js
  styles.css login.css dashboard.css
.env.example           # documented configuration template
```

The original data collection and training scripts remain in the repository for reference. The trained model and class ordering are not modified.
