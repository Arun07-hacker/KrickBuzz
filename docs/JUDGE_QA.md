# Krikbuzz Live — Judge Q&A Prep (32 Questions)

Concise, technically accurate answers grounded directly in the Krikbuzz Live source code.

---

### Problem, Motivation & Product

**1. What problem does Krikbuzz Live solve?**  
Live sports apps on mobile networks suffer from stale polled scores, dropped or duplicated events during reconnects, race-prone interactive games, noisy chat, and chatbots that invent stats. Krikbuzz Live addresses each with monotonic sequence-based WebSocket replay, atomic DB constraints, moderated chat, and fact-grounded AI.

**2. Why did you build a single-process MERN app instead of microservices?**  
One Node.js process serving Express, native `ws`, the simulator, background workers, and built `client/dist` eliminates cross-service latency, CORS friction, and deployment complexity at hackathon scale. The event-driven boundaries (`matchEvents`, `llm.js`) keep it straightforward to split out later.

**3. Why keep the `demo` match looping forever?**  
Judges opening the app at any hour in an incognito window should immediately see live balls, changing overs, and scoring — not an empty screen. Each cycle gets a fresh UUID `cycleId` while `seq` keeps rising monotonically forever.

**4. How is this useful beyond a hackathon demo?**  
The exact same architecture — atomic `seq` allocation, buffering-first replay, drain-wait backpressure, race-safe locking, and fact-validated AI — applies directly to real match feeds, live auctions, trading tickers, and collaborative classrooms.

---

### WebSockets, Realtime & Replay

**5. Why WebSockets instead of HTTP polling or Server-Sent Events (SSE)?**  
Polling wastes bandwidth/battery and adds polling-interval lag. SSE is one-way HTTP and has weaker tooling for custom ping/pong heartbeats and explicit backpressure control (`bufferedAmount`). Native `ws` gives bidirectional framing, low overhead, and multiplexed `ball`/`commentary`/`chat`/`leaderboard`/`summary` messages on one socket.

**6. How does replay work when a client reconnects?**  
In `server/src/ws/hub.js`, `#handleConnection` registers the socket in `mode: "buffering"` *before* querying MongoDB. It verifies the match exists (`4004` if not), streams missed balls (`seq > since`) in cursor batches of `500` sorted ascending, then loops draining `client.buffer` while skipping any ball with `seq <= lastSentSeq`, and finally flips `mode` to `"live"` synchronously.

**7. What happens if a client connects WITHOUT a `since` parameter?**  
`since` omitted means **live-only**: the hub skips DB history replay completely (still buffering during the `matchExists` check so no live ball is lost). Explicit `since=0` or `since=N` replays `seq > N`. This cut initial replay volume by **64.5×** in our 50-client WAN test (`16,135` → `250` balls).

**8. How do you guarantee zero missing AND zero duplicate balls during replay?**  
Two mechanisms work together: (1) subscribing to live events in `mode: "buffering"` *before* querying the DB guarantees no live ball slips between replay end and live subscription; (2) tracking `lastSentSeq` and skipping `seq <= lastSentSeq` both during buffer flush and on the client (`seenSeqsRef` Set in `useMatchSocket`) eliminates every overlap duplicate.

**9. How are sequence numbers generated safely under concurrency?**  
`appendBallAtomic()` (`server/src/services/matches.js`) calls `Match.findOneAndUpdate({ _id: matchId }, { $inc: { lastSeq: 1 } }, { new: true })`. MongoDB executes `$inc` atomically on a single document, so two concurrent callers never receive the same `seq`.

**10. What happens if the server crashes between `$inc` and inserting the ball?**  
On transient insert error, `appendBallAtomic()` retries up to 3× with the **same `seq`** (reading back on `E11000`). If the process died mid-window, `reconcileLastSeq()` runs at startup (`server/src/index.js`), aggregates `max(seq)` per match from `balls`, and resets `matches.lastSeq` so the next ball is strictly `max + 1` with no gap.

**11. What if a slow client connects with `since=0` and asks for 2,000 balls?**  
Older naive backpressure killed healthy slow clients when `ws.bufferedAmount` exceeded 1 MiB. Now replay mode uses `#waitForReplayDrain()`: at `>= 256 KiB`, it pauses on socket `'drain'` (with a `10ms` fallback poll), bounded by a **single overall 30s replay deadline** shared across the entire replay. Healthy clients finish cleanly; genuinely stalled clients close with `4008`.

**12. How do you detect dead/silent WebSocket connections?**  
A `20s` heartbeat interval sends WebSocket `ping` frames. Clients mark `isAlive = true` on `pong`; any client that misses a round is terminated and removed from its match room.

**13. How does your client avoid reconnect storms?**  
`useMatchSocket.js` uses exponential backoff (`500ms` base, `15s` cap) plus random jitter (`0–400ms`), spreading reconnect attempts across time. It also enforces a single active socket per `matchId` (safe against React StrictMode double-mounts).

**14. Does a slow fan hurt other fans during live broadcast?**  
In `broadcastBall()`, each ball is serialized **once** into a JSON string and written synchronously to live sockets. Any live socket whose `bufferedAmount > 1 MiB` is closed (`4008`) and terminated so one frozen client cannot stall the shared event loop or OOM the server.

---

### Authentication, Security & Roles

**15. How is authentication implemented?**  
Passwords are hashed with `bcryptjs` (10 rounds) and stored with `select: false` so hashes are never returned. Login/signup issue HS256 JWTs signed with `JWT_SECRET`. `requireAuth` verifies the token **and** re-fetches the user from MongoDB so deleted accounts or role changes take effect immediately.

**16. What stops a user from sending `{ "role": "admin" }` during signup?**  
`signupUser()` in `server/src/services/auth.js` ignores any `role` field in the request body and hardcodes `role: 'fan'`. Admin accounts are only seeded from `ADMIN_EMAIL` / `ADMIN_PASSWORD` environment variables.

**17. Why does `POST /api/matches/:id/ask` NOT require authentication?**  
The original competition contract required auth on predictions, chat, and admin simulate, not `/ask`. We kept `/ask` public and protected it with Zod length validation (`1–300` chars), a `60 req/min/IP` rate limit (`Retry-After`), prompt-injection guards, and numerical claim validation.

**18. How do you prevent NoSQL operator injection (e.g. `{"$ne": null}`)?**  
Every endpoint validates input with Zod flat primitive schemas (`.string()`, `.number()`, `.enum()`). Objects sent where strings or numbers are expected are rejected immediately with HTTP `400`.

**19. How do you prevent XSS in fan chat?**  
Chat text is validated as plain text and rendered purely through React JSX text nodes — never `dangerouslySetInnerHTML`. `helmet` also sets Content Security Policy headers.

**20. Why do you configure `TRUST_PROXY=1` instead of `trust proxy = true`?**  
`trust proxy = true` lets attackers spoof `X-Forwarded-For` headers freely. On Render and Fly.io, exactly **1** trusted proxy hop sits in front of the app and appends the real connecting IP as the rightmost entry. Setting `TRUST_PROXY=1` makes `req.ip` read only that proxy-appended IP, while local direct access keeps `TRUST_PROXY=0`.

---

### Predictions, Locking, Database & Concurrency

**21. How are prediction locks and duplicates enforced under race conditions?**  
Before inserting, `placePrediction()` rejects completed matches (`409`) and started/completed overs (`409` / `400`). To handle concurrent requests, we never rely on check-then-insert alone: MongoDB enforces a unique compound index `{ userId, matchId, cycleId, innings, over }`, converting duplicate-key `E11000` into HTTP `409`.

**22. Why does the prediction unique index include `cycleId`?**  
Because the `demo` simulator loops endlessly while keeping `seq` increasing. Without `cycleId`, a prediction for cycle 1 `(innings: 1, over: 0)` would collide with cycle 2's `(innings: 1, over: 0)` and lock fans out forever. `cycleId` isolates predictions, `overResults`, and summaries cleanly while preserving history.

**23. How does over scoring stay idempotent if triggered twice?**  
`scoreCompletedOver()` uses two guards: (1) insert-first `OverResult.create()` against unique index `{ matchId, cycleId, innings, over }` — a second caller hits `E11000` and exits immediately; (2) prediction updates filter `{ _id, scored: false }` so no prediction can ever be credited twice.

**24. Why don't you use MongoDB multi-document transactions or change streams?**  
Free-tier / standalone MongoDB deployments (and `mongodb-memory-server`) may not support transactions or replica-set change streams reliably. Atomic single-document `$inc`, unique indexes, insert-first guards, and an in-process `EventEmitter` keep everything compatible with Atlas M0 and standalone dev setups.

**25. How do you stop `balls` from growing forever in the looping `demo` match?**  
`pruneOldCycles()` keeps the current cycle plus the 2 previous cycles (3 total, ~800 balls) of `balls` and `overResults`, and runs on startup and cycle rollover — **never** touching `matches.lastSeq`. Legacy rows are pruned only when `activeCycleId` is a non-empty, non-legacy UUID so upgrading DBs cannot wipe an active cycle.

---

### AI, Moderation & Failure Policies

**26. How do you stop Ask the Match from hallucinating scores or player stats?**  
The LLM **never** computes stats. Rules-first classification maps the question to an intent, deterministic JS/MongoDB queries build verified JSON `facts`, the user question is wrapped in untrusted `<<<QUESTION>>>...<<<END_QUESTION>>>` delimiters, and `validateNumericalClaims()` rejects any output containing a digit absent from `facts` (falling back to a safe templated answer).

**27. Why does Gemini return `HTTP 429 RESOURCE_EXHAUSTED` on Render, and why doesn't it crash?**  
The simulator emits 1 ball every 3s (`20 RPM`), exhausting Gemini's free-tier quota on `gemini-3.8-flash`. Because `CommentaryQueue` runs asynchronously with a `3s` timeout, bounded concurrency (`2`), queue cap (`50`), and deterministic multilingual templates, the live feed stays instant and zero balls fail or stall.

**28. Why is chat moderation fail-open after the local filter?**  
Stage 1 (Zod) and Stage 2 (deterministic English/Hinglish abuse, spam, link-flood filter) always execute. If Stage 3 (LLM moderation) times out or errors, we log a warning and allow the message. *Trade-off:* keeps fan chat responsive during AI outages, at the cost of possibly missing subtle novel abuse until the LLM recovers.

---

### Deployment, Testing & Scaling

**29. Why did you move primary hosting from Fly.io to Render Free?**  
On Fly.io's trial without billing, machines shut down after exactly `5m0s` of uptime (`exit_code=0, oom_killed=false`). Render Free costs ₹0 with no credit card required, supports Docker, Singapore region, and full `wss://` WebSockets. Its honest trade-off is sleeping after 15 minutes of zero inbound traffic (~1 min cold start) and `0.1 CPU`.

**30. How did you prevent Render and Fly.io from corrupting the same `demo` match?**  
Each deployment points to a separate MongoDB database name (`seq` on Render was `~460` while Fly.io was `~1,069`), confirmed during live smoke testing so the two simulators never double-emit into the same collection.

**31. What breaks first at 100,000 concurrent fans, and how would you fix it?**  
Single-node socket/memory limits and the synchronous JS fan-out loop break first, followed by reconnect storms hitting MongoDB, Gemini rate limits, and process-local rate limiters. Fixes: stateless WS gateway pods connected via **Redis Pub/Sub or NATS** (no sticky sessions needed because replay is `seq`-based), **per-match in-memory ring buffers** (last 500 balls), CDN for static assets and cached match snapshots, DB read replicas, and Redis sliding-window rate limiters.

**32. How did you measure real WAN WebSocket latency without clock skew?**  
`scripts/loadtest.js` probes `GET /api/time` 7 times and uses the lowest-RTT sample (Cristian's algorithm) to estimate server-vs-client offset, reporting uncertainty (`± minRTT / 2`). It also separates **LIVE** vs. **REPLAY** balls and adds a **clock-independent fan-out spread** metric (`max(receiveTs) - min(receiveTs)` across all 50 clients on the same local clock).
