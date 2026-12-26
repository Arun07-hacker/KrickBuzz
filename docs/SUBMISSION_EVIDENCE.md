# Krikbuzz Live — Screenshots & Evidence Checklist

Capture these real screenshots/recordings directly from **https://krikbuzz-live-h10t.onrender.com** (and your local terminal) before submitting. Do not use mock or edited screenshots.

---

| # | Item | Suggested Format | What Must Be Visible | Why It Matters |
| --- | --- | --- | --- | --- |
| 1 | **Homepage / Landing View** | Desktop PNG + `360px` Mobile PNG | Sticky scoreboard, `Live` badge, team names, match selector (`demo` & `classic-1`), tabs bar, dark or light theme | First impression + proves mobile-first responsiveness and incognito access with zero setup |
| 2 | **Live Scoreboard** | PNG | Runs/wickets, overs (`O.B`), CRR, current batters & bowler, recent ball chips, **Pressure Meter** estimate bar | Confirms live derived scorecard + unique pressure estimate feature |
| 3 | **Ball-by-Ball Feed & Language Toggle** | PNG (or 10s GIF) | Multiple `#seq` deliveries (`0`, `1`, `4`, `6`, `W`), commentary text, `Template` tag, language dropdown (`en`/`hinglish`/`hi`/`ta`) | Shows monotonic `seq`, non-blocking feed, honest source tagging, and multilingual support |
| 4 | **Match Details (`classic-1` vs `demo`)** | PNG | Match switcher showing completed `classic-1` match with result banner + innings summary card (3 highlights) | Proves `/api/matches` holds more than one match and shows G2 summaries |
| 5 | **Authentication (Signup / Login)** | PNG | Clean `/signup` or `/login` form + logged-in header displaying fan name and `Logout` | Confirms M1 auth flow and accessible labelled inputs |
| 6 | **Prediction Interface** | PNG | Upcoming over selectable, `0-5` / `6-10` / `11+` buttons, submitted confirmation message | Proves M4 interactive fan prediction workflow |
| 7 | **Prediction Locking (`409`)** | PNG | Started/current over visually marked locked (and optionally DevTools/curl showing HTTP `409 OVER_LOCKED`) | Demonstrates server-enforced race-safe lock behavior |
| 8 | **Live Leaderboard** | PNG | Ranked rows (`rank`, `name`, `points`, exact/partial/total), current user highlighted, no email/password exposed | Shows MongoDB aggregation + live WS leaderboard update + privacy |
| 9 | **Fan Chat (+ `422` / `429` proof)** | PNG | Normal chat message + blocked abusive/link-flood error (`422`) or rate-limit retry banner (`429`) | Demonstrates M5 moderation pipeline and sliding-window rate limiter |
| 10 | **Ask the Match (+ Evidence & Refusal)** | 2 PNGs | (a) *"Who is the top scorer?"* with **"Show facts used"** expanded; (b) *"Who will win the World Cup?"* showing polite refusal | Proves M6 grounding, transparency, and refusal/injection resistance |
| 11 | **Reconnect Lab (Replay Recovery)** | 15–20s MP4 / GIF + PNG | Click **"Go offline 10s"** → `Offline` badge → reconnect → recovered `seq` list showing **0 gaps / 0 duplicates** | Strongest visual proof of M3 buffering-first WebSocket replay |
| 12 | **Render Deployment Status** | PNG | Render dashboard showing `krikbuzz-live`, **Live** green badge, Singapore region, Free plan, Docker, commit `49f4793` | Confirms genuine ₹0 production hosting *(blur/crop any env secret fields!)* |
| 13 | **Health Endpoint** | PNG | Browser or PowerShell showing `GET https://krikbuzz-live-h10t.onrender.com/api/health` → `{"status":"ok"}` | Confirms live healthy server + MongoDB ping |
| 14 | **Smoke Test & Test Suite Results** | Terminal PNG | Full output of `node scripts/smoke.mjs https://krikbuzz-live-h10t.onrender.com` (`13 passed, 0 failed`) and Vitest `88 + 14 = 102 passed` | Verifiable automated QA evidence |

---

### Quick Privacy Check Before Uploading Screenshots
- **Never** capture your Render **Environment** tab values, `.env` file, Atlas connection string, JWT secret, or Gemini API key.
- Crop browser bookmarks/notifications if recording a full-screen demo video.
- Verify no real personal passwords appear in terminal history before screenshotting.

### Optional Bonus Video (60–90 seconds)
Record one continuous screen capture walking through:
1. Live scoreboard advancing (`seq` incrementing).
2. Asking a grounded question + expanding **"Show facts used"**.
3. Clicking **"Go offline 10s"** in Reconnect Lab and watching missed balls recover cleanly in order.
