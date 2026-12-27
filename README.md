# KrikBuzz Live

KrikBuzz Live is a mobile-first, real-time cricket match centre featuring a continuous demo feed, live scoreboard, ball-by-ball commentary, over predictions, leaderboard, AI-moderated fan chat, and grounded Ask the Match Q&A.

## Architecture

- **Frontend:** React 19, Vite 8, Tailwind CSS 4, React Router 7, `socket.io-client`
- **Backend:** Node.js (ES modules), Express 5, Socket.IO (`/ws`), single-instance modular monolith
- **Database:** PostgreSQL with Prisma 7 and custom SQL constraints/indexes/triggers
- **Auth:** JWT (`HS256`, DB-backed user validation) and `bcrypt` (12 rounds); signups always receive role `fan`
- **AI:** Shared native-`fetch` Gemini REST client (chat moderation, async ball commentary processor, Ask the Match)
- **Testing:** Jest, Supertest, real PostgreSQL integration tests

> **Single-instance note:** The in-process demo simulator, AI commentary worker, and Socket.IO room gateway assume a single backend instance.

## Project structure

```text
backend/
  prisma/          Schema, SQL migrations, fixed 22-player seed, and bootstrap script
  src/
    config/        CORS and Prisma/PostgreSQL configuration
    middleware/    JWT auth, role authorization, and error handler
    modules/       auth, matches, predictions, chat, ai-commentary, ask-match, ai, realtime
    shared/        Shared Gemini REST client
  tests/           Unit, integration, concurrency, and frontend logic tests
frontend/
  src/
    components/    Layout, auth, common, and match-centre UI panels
    config/        Environment configuration (VITE_API_URL)
    context/       AuthProvider with token-scoped 401 cleanup and expiry scheduling
    hooks/         useMatchCentre (HTTP hydration + live demo Socket.IO sync)
    pages/         HomePage and AuthPage
    services/      Shared apiRequest client and domain service wrappers
    utils/         Pure cricket and match-centre utilities
  vercel.json      SPA rewrite rules for direct route refreshes
```

## Environment variables

### Backend (`backend/.env`)

| Variable | Required | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `DATABASE_URL` | Yes | — | PostgreSQL connection string |
| `JWT_SECRET` | Yes | — | Secret key for signing/verifying HS256 JWTs |
| `JWT_EXPIRES_IN` | No | `1h` | Token expiry duration |
| `FRONTEND_ORIGINS` | Yes (prod) | `http://localhost:5173` | Comma-separated allowed CORS/Socket.IO origins |
| `PORT` | No | `5000` | HTTP server port |
| `GEMINI_API_KEY` | For AI | — | Google Gemini API key (missing pauses commentary; moderation fails closed with 503) |
| `GEMINI_MODEL` | No | `gemma-4-26b-a4b-it` | AI model ID (verify availability in your Google AI Studio project) |
| `GEMINI_MODERATION_TIMEOUT_MS` | No | `5000` | Moderation request timeout |
| `GEMINI_COMMENTARY_TIMEOUT_MS` | No | `12000` | Commentary batch generation timeout |
| `GEMINI_COMMENTARY_MAX_OUTPUT_TOKENS` | No | `1024` | Max output tokens per commentary batch |
| `GEMINI_ASK_TIMEOUT_MS` | No | `8000` | Ask the Match timeout |
| `SIMULATOR_TICK_INTERVAL_MS` | No | `2000` | Demo simulator delivery interval in ms (`500`–`3000`) |
| `COMMENTARY_PROCESSOR_ENABLED` | No | `true` | Set to `false` to disable background commentary worker |

### Frontend (`frontend/.env`)

| Variable | Required | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `VITE_API_URL` | No | `http://localhost:5000` | Backend HTTP + Socket.IO base URL |

## Local setup

```bash
# Backend
cd backend
npm install
npx prisma generate --config prisma7.config.ts
npm run db:bootstrap
npm run dev

# Frontend (separate terminal)
cd frontend
npm install
npm run dev
```

`npm run db:bootstrap` works safely on both **fresh empty PostgreSQL databases** and **existing seeded databases** without modifying applied migration checksums. It applies all migrations, ensures the exact fixed 22-player India vs Australia roster exists, and verifies roster integrity.

## API summary

- `GET /api/health` — liveness check (`{ status: "ok" }`)
- `GET /api/ready` — database readiness check (`200` / `503`)
- `POST /api/auth/signup`, `POST /api/auth/login`
- `GET /api/matches` (public), `GET /api/matches/:id/balls?since=&limit=` (public; supports `demo` and match UUID)
- `POST /api/matches/:id/simulate` (admin-only, non-demo matches)
- `POST /api/matches/:id/predictions` (fan-only), `GET /api/matches/:id/leaderboard` (auth)
- `POST /api/matches/:id/chat` (fan-only, Gemini moderated, 5/10s rolling limit), `GET /api/matches/:id/chat` (auth)
- `GET /api/matches/:id/commentary?since=&limit=` (auth; supports `demo` and match UUID)
- `POST /api/matches/:id/ask` (auth; grounded strictly in stored match facts)
- Socket.IO at `/ws` with JWT handshake, independent `since`/`commentarySince` cursors, and server-derived rooms (`feed:demo` / `match:<uuid>`)

## Verification commands

```bash
# Backend tests (requires local PostgreSQL)
cd backend
npm test

# Frontend lint and production build
cd frontend
npm run lint
npm run build
```

## Deployment notes

- **Backend (Render):** Use a single instance. Set all required environment variables, run `npm run db:bootstrap` before starting `npm start`, and configure `/api/ready` as the readiness check.
- **Frontend (Vercel):** Set `VITE_API_URL` to your backend HTTPS origin. `frontend/vercel.json` handles SPA route rewrites (e.g. `/auth` refresh) while preserving static assets.
