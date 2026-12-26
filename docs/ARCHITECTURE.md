# Krikbuzz Live — Technical Architecture

This document describes the **actual implemented behavior** of Krikbuzz Live as verified against the source code in `server/src/` and `client/src/`. (See also root [ARCHITECTURE.md](../ARCHITECTURE.md) for the concise scaling summary.)

---

## 1. High-Level System Architecture

```mermaid
flowchart TB
  Browser["React 18 + Vite PWA (Browser)"]
  SW["Service Worker (sw.js)"]
  Proxy["TLS Reverse Proxy (Render / Fly.io, TRUST_PROXY=1)"]

  subgraph Process["Single Node.js 20 Process (server/src/index.js)"]
    Express["Express HTTP Server (server/src/app.js)"]
    Static["Static SPA Assets (client/dist)"]
    WS["MatchWebSocketHub (/ws, server/src/ws/hub.js)"]
    Sim["MatchSimulator (server/src/simulator/index.js)"]
    Bus["matchEvents (EventEmitter)"]
    Pred["Prediction Scorer (services/predictions.js)"]
    Comm["CommentaryQueue (services/commentary.js)"]
    Summ["SummaryWorker (services/summaries.js)"]
  end

  Mongo[("MongoDB Atlas M0")]
  Gemini["Google Gemini API (gemini-3.8-flash)"]

  Browser <--> SW
  Browser -->|HTTPS /api/*| Proxy
  Browser <-->|WSS /ws?matchId&since| Proxy
  Proxy --> Express
  Proxy <--> WS
  Express --> Static
  Express <--> Mongo
  Sim -->|appendBallAtomic| Mongo
  Sim -->|emit ball / inningsEnd| Bus
  Bus --> WS
  Bus --> Pred
  Bus --> Comm
  Bus --> Summ
  Pred <--> Mongo
  Pred -->|emit leaderboard| Bus
  Comm <--> Mongo
  Comm -->|3s timeout| Gemini
  Comm -->|emit commentary| Bus
  Summ <--> Mongo
  Summ -->|6s timeout| Gemini
  Summ -->|emit summary| Bus
```

---

## 2. Frontend-to-Backend Request Flow

1. **Same-origin serving:** In production (`NODE_ENV=production`), `createApp()` in `server/src/app.js` serves `client/dist` via `express.static()` and uses a SPA fallback that **explicitly skips** `/api`, `/api/*`, `/ws`, and `/ws/*`.
2. **REST client (`client/src/api.js`):** Sends relative `/api/...` requests with `Authorization: Bearer <token>` when authenticated. Reads `Retry-After` headers into `ApiError.retryAfter` for `429` handling.
3. **Initial match load (`client/src/pages/MatchCentrePage.jsx`):**
   - Calls `/api/matches`, `/api/matches/:id`, cursor-paged `/api/matches/:id/balls?since=...` (`fetchAllMatchBalls`), `/leaderboard`, `/chat?limit=50`, and `/summaries` in parallel.
   - Seeds `useMatchSocket` with **all** loaded sequence numbers so WS replay resumes strictly after the highest loaded `seq`.
   - Filters displayed balls to the active `cycleId` and guards against stale async responses using `cycleReqTokenRef` + `activeCycleIdRef`.
4. **Live updates:** `useMatchSocket` maintains one active WebSocket per `matchId`, merges incoming `ball`, `commentary`, `chat`, `leaderboard`, and `summary` events, and calls `refreshMatchDetails()` (`GET /api/matches/:id`) on each ball to keep the backend scorecard authoritative and detect `cycleId` rollovers.
5. **Service worker (`client/public/sw.js`):** Caches only the app shell and public unauthenticated `GET /api/matches` / `GET /api/matches/:id`. Never caches `/ws` or authenticated/mutating endpoints.

---

## 3. REST API Request Pipeline

```mermaid
flowchart LR
  Req["Incoming HTTP Request"] --> Trust["trust proxy (TRUST_PROXY=1)"]
  Trust --> Sec["Helmet CSP + CORS (credentials:false) + 1MB JSON limit"]
  Sec --> Val["Zod Validation (validateBody / validateQuery)"]
  Val --> Auth["requireAuth (JWT HS256 + DB user lookup)"]
  Auth --> Role["requireRole('admin') if admin route"]
  Role --> RL["In-Memory Rate Limiter (if limited route)"]
  RL --> Handler["Route Handler -> Service -> MongoDB"]
  Handler --> Err["Global Error Handler (AppError -> exact HTTP status)"]
```

- **Important ordering:** Validation (`validateBody`) runs **before** rate limiting on `/signup`, `/chat`, and `/ask`, so malformed payloads return `400` without consuming quota.
- **NoSQL injection prevention:** Zod expects flat primitives (`.string()`, `.number()`, `.enum()`), rejecting operator objects like `{"$ne": null}` with `400`.

---

## 4. Match Simulator Workflow & Ball Event Broadcasting

`MatchSimulator` (`server/src/simulator/index.js`) drives `matchId = "demo"` every `SIMULATOR_INTERVAL_MS` (`3000ms` default), serialized via an internal promise queue (`enqueue`) so concurrent ticks, fast-forwards, and restarts never race.

1. Reads `matches` doc for `demo`. If `status === 'completed'`, atomically increments `cycle`, generates a fresh UUID `cycleId`, resets `currentInnings: 1`, `target: null`, **leaves `lastSeq` untouched**, and runs `pruneOldCycles()`.
2. Loads current-cycle balls and runs `reconstructInningsState()` (resumes striker, non-striker, bowler, over, legal ball count, and totals seamlessly across restarts).
3. Picks a weighted T20 outcome (dot, 1, 2, 3, 4, 6, wide, no-ball, leg-bye, wicket).
4. **Persist BEFORE broadcast:** Calls `appendBallAtomic()`, which atomically runs `$inc: { lastSeq: 1 }` on `matches` and inserts the ball (retrying up to 3× with the **same `seq`** on transient failure, reading back on `E11000`).
5. Computes updated scorecard via pure `computeScorecard()` and emits `matchEvents.emit('ball', { matchId, ball, scorecard, serverTs })`.
6. After broadcast, advances `currentInnings` (1 → 2 with `target = innRuns + 1`) or completes the match (`status: 'completed'`, `resultText`), emitting `inningsEnd`.

**Startup safety (`server/src/index.js`):**
`connectDb()` → `ensureAllIndexes()` → `seedAdminUser()` → `seedMatches()` → `reconcileLastSeq()` → guarded `pruneOldCycles()` (`demo` only) → workers → simulator → WS hub → `server.listen(PORT, '0.0.0.0')`.

---

## 5. WebSocket Connection Lifecycle & Sequence-Number Replay

```mermaid
stateDiagram-v2
  [*] --> Connecting: /ws?matchId=id[&since=n]
  Connecting --> Closed4000: missing matchId / bad URL
  Connecting --> Buffering: register in room immediately
  Buffering --> Closed4004: match does not exist
  Buffering --> Replaying: since param present
  Buffering --> Flushing: since omitted (live-only)
  Replaying --> Closed4008: stalled past overall 30s deadline
  Replaying --> Flushing: all cursor batches (500/batch) sent
  Flushing --> Flushing: live events arrived during async drain
  Flushing --> Live: buffer empty (sync transition)
  Live --> Closed4008: bufferedAmount > 1 MiB
  Live --> Terminated: missed 20s ping/pong heartbeat
  Live --> [*]: client disconnect / shutdown
```

- **`since` omitted = live only:** Skips DB replay queries completely, still buffering any live events emitted during `matchExists()`.
- **Explicit `since=<n>` (including `0`):** Streams `{ matchId, seq: { $gt: cursor } }` sorted ascending in batches of `500`, yielding with `setImmediate()` between full batches.
- **Slimmed wire payload (`serializeBall`):** Omits `nonStriker`, `extraType`, `wicketKind`, `dismissed` when null, and omits `commentary` when all languages are null. Always keeps contract fields and aliases (`id`, `runs`, `isWicket`).
- **Drain-wait replay backpressure:** When `ws.bufferedAmount >= 256 KiB` during replay or buffer flush, `#waitForReplayDrain()` pauses on socket `'drain'` (with a `10ms` fallback poll) bounded by a **single overall 30s replay deadline** shared across the entire replay. Healthy `since=0` clients replaying 800–2,000+ balls are never prematurely killed; stalled sockets close with `4008`.
- **De-duplication & live handoff:** Step 5 loops `while (client.buffer.length > 0)`, skipping any ball with `seq <= client.lastSentSeq`, then switches `client.mode = 'live'` synchronously once empty.
- **Broadcast efficiency:** `broadcastBall()` serializes each ball JSON string **once** and writes the same payload to all live sockets in the room.
- **Client reconnect (`useMatchSocket.js`):** Exponential backoff (`500ms` base, `15s` cap) + jitter (`0–400ms`), always reconnects with `since=<lastSeq>`, de-dupes by `seq`.

---

## 6. Prediction Lifecycle & Idempotent Scoring

```mermaid
sequenceDiagram
  participant Fan
  participant API as POST /predictions
  participant DB as MongoDB
  participant Sim as Simulator
  participant Scorer as Prediction Scorer
  participant Hub as WS Hub

  Fan->>API: { innings, over, bucket } + Bearer JWT
  API->>DB: Verify match live, over not started/completed
  API->>DB: Prediction.create() (UNIQUE userId,matchId,cycleId,innings,over)
  alt Duplicate (E11000) or Over Started
    API-->>Fan: 409 Conflict
  else Success
    API-->>Fan: 201 Created
  end
  Sim->>Scorer: emit 'ball' (legal=true, ballInOver=6)
  Scorer->>DB: OverResult.create() (insert-first UNIQUE matchId,cycleId,innings,over)
  alt Already scored (E11000)
    Scorer-->>Scorer: Exit silently
  else First scorer
    Scorer->>DB: Update only predictions { scored: false } (10 / 3 / 0 pts)
    Scorer->>DB: Aggregate leaderboard ($group + $lookup)
    Scorer->>Hub: emit 'leaderboard'
    Hub-->>Fan: { type: "leaderboard", leaderboard }
  end
```

---

## 7. Authentication & RBAC Flow
- **Signup (`POST /api/auth/signup`):** Lowercases email, hashes password with `bcryptjs` (10 rounds), **hardcodes `role: 'fan'`** regardless of request body, returns HS256 JWT + public user (`passwordHash` never returned).
- **Login (`POST /api/auth/login`):** Checks failure-only rate limiters (`30/min` IP+email, `200/min` IP). Only HTTP `401` failures increment counters; valid logins never consume quota.
- **Middleware (`server/src/middleware/auth.js`):** `requireAuth` verifies HS256 JWT **and queries MongoDB (`findUserById`)** so deleted accounts or role updates apply immediately. `requireRole('admin')` enforces `403` for fans (`POST /api/matches/:id/simulate`).

---

## 8. MongoDB Data Flow & Retention
- **Collections:** `users`, `matches`, `balls`, `predictions`, `overResults`, `chatMessages`, `summaries`. No multi-document transactions or change streams are used (full standalone & Atlas M0 compatibility).
- **Legacy index cleanup:** `ensureAllIndexes()` safely drops superseded pre-`cycleId` unique indexes before creating `cycleId`-scoped unique indexes.
- **3-cycle retention (`pruneOldCycles`):** Keeps the current `demo` cycle plus 2 previous cycles (~800 balls) of `balls` and `overResults`. Legacy rows (`cycleId: 'legacy'`, `null`, or missing) are pruned **only when `activeCycleId` is a non-empty, non-legacy string**, ensuring upgrades never wipe an active legacy cycle. `matches.lastSeq` is never modified.

---

## 9. AI Commentary, Ask the Match, Moderation & Fallbacks

```mermaid
flowchart TB
  BallEvt["matchEvents 'ball'"] --> CQ["CommentaryQueue (concurrency=2, cap=50)"]
  CQ -->|Queue full / no key / timeout / 429 / bad digits| Tpl["Deterministic Template (en/hinglish/hi/ta)"]
  CQ -->|Within budget| Gem["Gemini API (gemini-3.8-flash, 3s timeout)"]
  Gem --> Val["validateNumericalClaims()"]
  Val -->|All numbers in facts| Save["Save on balls.commentary.<lang> + emit 'commentary'"]
  Val -->|Unexpected digit| Tpl
  Tpl --> Save
```

- **Ask the Match (`services/ask.js`):** Public (`60/min/IP`). Rules-first guard rejects prompt injections, future predictions, and unrecorded stats with `"I can only answer from this match's recorded data."` Supported intents compute verified facts from MongoDB + `computeScorecard()`, wrap the user question in `<<<QUESTION>>>...<<<END_QUESTION>>>`, call Gemini (`6s` timeout) purely for phrasing, and validate every number against `facts` before returning `{ answer, facts, intent, source }`.
- **Innings Summary (`services/summaries.js`):** Computes 3 deterministic highlights on `inningsEnd`, optionally phrases via Gemini (`6s` timeout + numerical validator), enforces idempotency via unique `{ matchId, cycleId, innings }`, and broadcasts `{ type: "summary" }`.
- **Moderation (`services/moderation.js`):** 3 stages — Zod → local deterministic filter (English + Hinglish abuse, spam, link flood) → Gemini strict JSON (`3s` timeout). Failure policy is **fail-open after Stage 2**: if Gemini fails/times out, Stage 2 remains active and chat stays live (logged as a warning).
- **Error redaction (`server/src/ai/llm.js`):** Omits deprecated `temperature` parameter for Gemini 3.x compatibility; `parseGeminiHttpError()` extracts safe `{ status, message }` summaries while redacting API keys and `?key=` parameters.

---

## 10. Failure Handling & Recovery Summary

| Failure Scenario | System Behavior |
| --- | --- |
| Crash between `$inc: { lastSeq }` and ball insert | `reconcileLastSeq()` resets `lastSeq` to `max(seq)` on boot; zero seq gaps. |
| Network drop / WS disconnect | Client reconnects with exponential backoff + jitter using `since=<lastSeq>`. |
| Slow reconnecting client (`since=0`) | Replay pauses on `'drain'` up to overall `30s` deadline; stalled socket closed with `4008`. |
| Duplicate parallel prediction submission | MongoDB unique index throws `E11000` → clean HTTP `409`. |
| Gemini `429` / `400` / timeout / hallucinated digit | Immediate deterministic template fallback; zero impact on live WS feed. |
| Render Free 15m idle sleep | First request wakes container (~1 min); boot reconciles `lastSeq` and resumes simulator cleanly. |
