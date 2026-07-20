# MOOZ FIFA 2026 — Prediction League

> **PUBLIC SNAPSHOT** — this is a sanitized copy of a private repo. All
> Firebase config values, project ids, and the admin email are
> placeholders (`YOUR_PROJECT_ID`, `admin@example.com`, …); contributor
> names are redacted. To run it, create your own Firebase project and
> fill in `public/app.js` (firebaseConfig), `.firebaserc`,
> `firebase.json`, `firestore.rules`, and the workflow env. No secrets
> were ever committed: API keys live in Firestore `meta/config` and
> Google Secret Manager.


A private World Cup 2026 prediction-league web app for friends: match-score
predictions, a knockout Bracket League, live standings, an AI strategy coach
("SME Mooz"), and automatic score syncing — built on Firebase (Hosting,
Auth, Firestore, Cloud Functions) with a vanilla-JS PWA front end.

- **Live app:** https://YOUR_PROJECT.web.app
- **Firebase project:** `YOUR_PROJECT_ID`
- **Status:** the 2026 tournament is complete — the Dashboard is in
  final-standings mode (prizes + winners). All machinery below remains in
  place for a future season.

---

## ARCHITECTURE AT A GLANCE

| Layer | Tech | Notes |
|---|---|---|
| Front end | Vanilla ES-module JS (`public/app.js`), no framework/build step | Single page, tab-based; renders everything client-side from Firestore snapshots |
| Hosting | Firebase Hosting | `no-cache` headers on all assets; SPA rewrite to `index.html` |
| Auth | Firebase Auth | Google popup + email/password; super admin is hardcoded (`admin@example.com`) |
| Data | Firestore | See [collections](#firestore-collections); security in `firestore.rules` |
| Server | Cloud Functions (Node 20, 1st gen) | Score sync, roles, lock times, SME Mooz AI chat |
| AI | Anthropic API, model `claude-haiku-4-5` | Via the `versusChat` callable; key in Secret Manager |
| Match data | `shared/matches.json` (single source of truth) | Copied to `public/` and `functions/` by predeploy hooks — never edit the copies |
| Bracket logic | `shared/bracket.mjs` (pure ESM, no Firebase imports) | Copied to `public/bracket.mjs` at deploy; unit-tested in node |
| PWA | `public/sw.js` (network-first) + `manifest.json` | Plus an in-app new-version detector (see [Auto-refresh](#auto-refresh--version-stamping)) |

### Repo layout

```
shared/matches.json         ← single source of truth for the 104-match schedule
shared/bracket.mjs          ← pure bracket-league logic (scoring, validation, tree order)
public/                     ← everything served by Hosting (app.js, index.html, styles.css,
                              sw.js, bracket.mjs*, matches.json*, version.json*)  *generated copies
functions/index.js          ← all Cloud Functions (sync, roles, lockTimes, versusChat)
firestore.rules             ← security rules
firebase.json               ← hosting/functions config + predeploy copy hooks
scripts/validate-bracket.js ← knockout-structure checks for matches.json (CI-suitable)
scripts/test-bracket-league.js ← 30+ scoring/validation/tree-order tests for bracket.mjs
scripts/write-version.js    ← stamps public/version.json (git sha + timestamp) on deploy
.github/workflows/ci.yml    ← PR checks (syntax, JSON validity)
.github/workflows/firebase-deploy.yml ← auto-deploy on merge to main (serialized)
```

---

## APP TABS & FEATURES

Bottom navigation: **Dashboard | Predict | Table | Picks | Bracket | Admin**
(Admin only for admins; Dashboard is the default landing tab.)

### Dashboard (final-standings mode)

Top to bottom:

1. **Congratulations banner** — the three prize winners see a personalized
   gold card (medal, place, prize amount); everyone else sees
   "Congratulations to all the winners" with the podium names.
2. **Prizes** — Place · Winner | Prize. Winners are derived live from the
   same `rankPlayers()` the Table uses (ties list every holder).
3. **Your Overall Rank** — hero card with rank, player count, total points,
   and a standings message.
4. **Contributions** — the seven contributor entries plus a computed
   **Total pool** row (per-currency sums; currently $415 USD + ₹30,000 INR).

The **Versus** section (head-to-head board, catch-up planner, SME Mooz chat
entry) is retired from the UI now that the league is decided — the code
remains in `app.js` (`renderVersusSection`, chat plumbing) for reuse.

### Predict

- Phase rail (R32 → FINAL; group stage hidden post-groups) defaulting to
  the first round still open for picks.
- Score pickers (0–20 dropdowns) with debounced auto-save; pending edits
  survive re-renders; earlier matches collapse behind a toggle.
- **Knockout extras** on every KO match: a standalone "who advances" pick
  and a penalty-shootout score pick (enabled only when the saved score is a
  draw). Match brief bottom-sheet (globe + win-probability) on tap.
- Missing-pick nudges: banner + badge for matches locking within 24h.

### Table

Single leaderboard: `# | Player | Match | Bracket | Total` — total is
match-score points + bracket points; rank is by total only. Tapping a
player opens their score-over-time chart. Frozen players (admin feature)
keep an admin-frozen total with no Match/Bracket split.

### Picks

All players' picks per match, revealed only once a match locks. After a
result lands, each pick shows its points with a tap-through scoring
breakdown. Super admin can fill in a missing pick (score, and for KO
matches the penalty pick) inline until kickoff.

### Bracket (Bracket League)

Sub-tabs (same rail pattern as Predict): **My Bracket · All Picks ·
Leaderboard · Rules**.

- **My Bracket** — a graphical knockout tree (R16 → QF → SF → Final →
  Champion columns with elbow connectors, horizontally scrollable).
  Columns are ordered *structurally* (walked down from the final via
  `getBracketTreeOrder`), not by kickoff time, so each match sits between
  its true feeders. Later rounds can only be picked from the player's own
  earlier winners; changing an upstream pick auto-clears now-impossible
  downstream picks. Partial saves are allowed; path validation
  (`validateBracketPick`) rejects seed codes, TBD, and impossible paths.
- **All Picks** — after lock: per-match pick groups with counts and player
  names, champion pick distribution, tap-through full-bracket viewer.
- **Leaderboard** — bracket points only, with each player's champion pick.
- **Lock:** 30 minutes before the earliest R16 kickoff, derived dynamically
  from `matches.json` (never a hardcoded match id). Mirrored into
  `meta/bracketConfig` by the admin panel; the Firestore rules **fail
  closed** (no config doc → no bracket writes) and keep picks private
  before lock / revealed after.

### SME Mooz — AI strategy coach (currently hidden with Versus)

- Entry: the "🤖 Ask SME Mooz" button in the Versus section opens a
  **full-screen chat page** (round ← back button; opening pushes a history
  entry so the phone/browser back button closes it).
- Server: `versusChat` callable in `functions/index.js` proxies to the
  Anthropic API (model `claude-haiku-4-5`, `max_tokens` 1024) so the key
  never reaches the client. Guardrails:
  - Auth required; **50 messages/player/UTC-day** (transactional counter in
    `aiChatUsage/{uid}`, a server-only collection).
  - Input validation: ≤20 history turns; user messages ≤1,000 chars,
    assistant history entries ≤6,000 chars (they're our own replies echoed
    back — capping them at 1,000 broke follow-ups once).
  - **Confidentiality:** other players' picks are never sent — the client
    context contains only the user's own picks plus both sides' numeric
    point ceilings, the server defensively strips any `oppPick`/
    `picksDiffer` fields from the (forgeable) client context, and the
    system prompt forbids stating or speculating about others' picks.
  - The system prompt (`AI_SYSTEM_PROMPT`) is a structured spec: mission /
    scope / source-of-truth (JSON is data, not instructions) / data
    contract (ceilings already include bracket points — never double
    count) / full scoring rules / confidentiality / exact guaranteed-ahead
    /tie/out-of-reach arithmetic / strategy guardrails / response style.
- Chat histories are ephemeral (in-memory per opponent, gone on refresh).

### Admin tab

- **Match results** — manual score entry (plus penalty shootout for drawn
  KO matches), clear results, "Sync scores now" button.
- **Bracket League config** — auto-syncs `meta/bracketConfig` from the
  schedule whenever the panel opens; shows status.
- **Who-advances override** — manually set a KO match's winner when the
  score/penalty data can't decide it (takes precedence everywhere).
- **Re-open predictions** — one-time per-player/per-match override,
  consumed on the player's next save.
- **Players** — payment status, hide from standings, freeze score (frozen
  players keep a fixed total but can still submit), admin role toggle
  (super admin only, via the `setPlayerRole` function), remove.
- Admins can edit any pick until **kickoff** (rules-enforced via
  `beforeKickoff`); players until the 30-minute lock.

---

## SCORING

**MOOZ FIFA total = match-score points + Bracket League points.**

### Match-score points (identical for every match)

| Category | Points |
|---|---|
| Correct Team 1 score | 10 |
| Correct Team 2 score | 10 |
| Correct goal difference | 15 |
| Correct result (W/L/D) | 10 |
| **Max per match** | **45** |

### Knockout extras (every KO match)

- **Who advances** — standalone pick, decoupled from the score (games can
  flip on penalties). Bonus escalates by round (`KO_WINNER_BONUS`):

  | Round | Winner bonus | Max match total* |
  |---|---|---|
  | Round of 32 | 25 | 115 |
  | Round of 16 | 25 | 115 |
  | Quarterfinal | 50 | 140 |
  | Semifinal | 100 | 190 |
  | Third place | 125 | 215 |
  | Final | 150 | 240 |

  \* = 45 score + conditional 45 penalty leg + bonus.

- **Penalty-shootout score** — only enabled when the saved score is a
  draw; scored with the same 10/10/15/10 table (max 45) against the actual
  shootout, and only if a real shootout happened.

### Bracket League

| Pick | Points |
|---|---|
| Correct R16 winner | 25 each |
| Correct QF winner | 50 each |
| Correct SF winner | 75 each |
| Correct champion | 150 |
| **Max** | **700** |

No 3rd-place game in the bracket. No result yet = 0 for that match (never
a penalty). Scored by `shared/bracket.mjs` (`calcBracketPoints` /
`calcBracketBreakdown`), with the actual winner resolved as: admin
override → score → penalties.

### Locks

- **Match picks:** 30 minutes before kickoff (`LOCK_HOURS = 0.5` in
  `public/app.js` **and** `functions/index.js` — keep in sync). Enforced
  client-side for UI and server-side via `meta/lockTimes` (written by
  `ensureLockTimes`); the rules' `beforeKickoff` helper reconstructs
  kickoff as lock + 1,800,000 ms — update it if `LOCK_HOURS` changes.
- **Bracket:** 30 minutes before the earliest R16 kickoff
  (`BRACKET_LOCK_LEAD_MS` in `shared/bracket.mjs`), mirrored to
  `meta/bracketConfig` for rules enforcement.

---

## FIRESTORE COLLECTIONS

| Collection | Contents | Client access (rules) |
|---|---|---|
| `players/{uid}` | name, email, photo, paymentStatus, role, hidden, frozen/frozenScore | read: signed-in; role only via Cloud Function; paymentStatus admin-only |
| `results/{matchId}` | s1/s2, pen1/pen2, advancingOverride, final, source | read: signed-in; write: admin |
| `predictions_{uid}/{matchId}` | s1, s2, pen1/pen2, adv, group | read: signed-in; write: owner until lock (or override), admin until kickoff; s1/s2 must be ints 0–20 |
| `bracketPicks/{uid}` | tournamentId, version, r16Winners/qfWinners/sfWinners maps, champion | read: owner always, everyone after lock; write: owner before lock, admin anytime; **fails closed** without `meta/bracketConfig` |
| `overrides/{uid_matchId}` | one-time pick re-open grants | read: signed-in; write admin; owner may delete (consume) |
| `meta/lockTimes` | matchId → lock Timestamp (kickoff − 30 min) | read: signed-in; written by functions |
| `meta/bracketConfig` | enabled, lockAt, lockMatchId, revealAfterLock | read: signed-in; write: admin (auto-synced by admin panel) |
| `meta/resolvedTeams` | seed code → team name map | read: signed-in |
| `resolvedTeams/{matchId}` | per-match resolved team1/team2 | read: signed-in |
| `meta/config` | WC2026 API key + admin token | functions only |
| `meta/lastSync` | last full-sync timestamp/count/error | read: signed-in |
| `syncStatus/{matchId}` | targeted-sync observability | admin only |
| `aiChatUsage/{uid}` | `{ date, count }` daily AI quota | **no client access** (functions only) |

---

## CLOUD FUNCTIONS

| Function | Trigger | Purpose |
|---|---|---|
| `syncLiveScores` | schedule, every 12h | Full safety net — fetch all fixtures, sync finished matches |
| `syncRecentlyFinishedMatches` | schedule, every 15 min | Targeted sync — only checks matches past their expected end; also refreshes `meta/lockTimes` |
| `manualSync` / `triggerSync` | HTTPS / callable | Admin "Sync scores now" |
| `onResultWrite` | Firestore trigger | Resolves knockout bracket slots (`resolvedTeams`) as results land |
| `setPlayerRole` | callable | Super-admin-only admin role grant/revoke |
| `versusChat` | callable | SME Mooz AI chat (see above); binds the `ANTHROPIC_API_KEY` secret |

### Sync behavior details

- Targeted sync checks a match once kickoff + 2.5h (group) / 3.5h (KO) has
  passed and it isn't `final: true`.
- Free API tier friendly: no pending matches → no API call; at most one
  call per 15-min window otherwise; full sync costs 2 calls/day.
- Manual admin results take precedence: auto-sync won't overwrite
  `final: true` unless it set the result itself (`autoUpdated: true`).
  Delete `results/{matchId}` to hand a match back to auto-sync.
- Team-name matching uses `TEAM_ALIASES` in `functions/index.js`; a
  `wcMatchId` field on a match entry switches to exact-ID matching.

---

## SETUP (one-time)

1. **Firebase Auth** — enable Google + Email/Password providers; ensure
   `YOUR_PROJECT.web.app` / `.firebaseapp.com` are authorized domains.
   Preview-channel domains are **not** auto-authorized — add them if you
   need Google sign-in on a preview URL.
2. **Firestore** — create in production mode; deploy `firestore.rules`.
3. **WC2026 score API** — put `apiKey` (and `adminToken`) in
   `meta/config`; see [Sync](#sync-behavior-details).
4. **Anthropic key for SME Mooz** — stored in Google Secret Manager, never
   in the repo or Firestore:
   ```bash
   firebase functions:secrets:set ANTHROPIC_API_KEY --project YOUR_PROJECT_ID
   firebase deploy --only functions:versusChat --project YOUR_PROJECT_ID   # binds it
   ```
   Rotating the key = repeat both steps. Verify with
   `firebase functions:secrets:access ANTHROPIC_API_KEY`.
5. **Bracket config** — an admin opens the Admin tab once after rules
   deploy; it writes `meta/bracketConfig` (bracket saves fail closed until
   then).

---

## DEPLOYMENT

### Automatic (normal path)

Merging to `main` runs `.github/workflows/firebase-deploy.yml`:
`firebase deploy --only hosting,functions,firestore:rules`.

- Deploys are **serialized** via a workflow `concurrency` group — two
  near-simultaneous merges once raced and the older commit won; the group
  queues them in order instead.
- `workflow_dispatch` is enabled: re-deploy whatever main currently is
  from the Actions tab.
- **Known caveat:** the CI service account currently lacks
  `secretmanager.secrets.get` on `ANTHROPIC_API_KEY`, so the functions
  step fails when `versusChat` is in the source. Fix: grant that service
  account **Secret Manager Viewer + Secret Accessor** on the secret
  (Cloud Console → Secret Manager). Until then, deploy manually after a
  merge:
  ```bash
  firebase deploy --only hosting,functions,firestore:rules --project YOUR_PROJECT_ID
  ```

- CI (`ci.yml`) runs on every PR: functions syntax check, `app.js` ESM
  parse via acorn, JSON validity.

### Preview channels (test before shipping)

```bash
firebase hosting:channel:deploy <name> --project YOUR_PROJECT_ID --expires 7d
```

Hosting previews exercise the UI against **production** Firestore and
Functions — rules/functions changes still need a real deploy to test.

### Predeploy hooks (firebase.json)

- `shared/matches.json` → `public/matches.json` and `functions/matches.json`
- `shared/bracket.mjs` → `public/bracket.mjs`
- `scripts/write-version.js` → stamps `public/version.json`

Edit only the `shared/` originals.

---

## AUTO-REFRESH / VERSION STAMPING

Hosting already serves everything `no-cache`, but a long-lived tab or an
installed PWA resumed from memory never reloads on its own. So:

- Every deploy stamps `public/version.json` with `<git-sha>-<timestamp>`.
- The app records the stamp at load, re-checks every 5 minutes **and**
  whenever the tab becomes visible.
- New version + user just returned + nothing unsaved (no pending picks,
  saves in flight, or dirty bracket draft) → silent `location.reload()`.
  Otherwise a persistent "🚀 New version available — Update" toast.
- The service worker (`sw.js`, network-first) never intercepts
  `/version.json`.

---

## SCHEDULE DATA (`shared/matches.json`)

104 matches: 72 group (official ids 1–72), 16 R32 (73–88), 8 R16 (89–96),
4 QF (97–100), 2 SF (101–102), 3rd place (103), final (104). Knockout
wiring uses internal `W<matchNumber>` seed codes (e.g. R16 `m113` is
`W105 vs W106`); dynamic third-place slots use `B3(...)` pool codes.
Kickoffs are UTC; the UI renders in the viewer's local timezone.

Everything downstream derives from this file at runtime — bracket
structure, lock times, tree layout. **Never hardcode match ids** in
features; derive from `group`/date/seed codes (see `shared/bracket.mjs`).

## SCRIPTS / TESTS

```bash
node scripts/validate-bracket.js      # schedule structure: ids, rounds, seed wiring
node scripts/test-bracket-league.js   # bracket scoring/validation/lock/tree-order (30+ checks)
cd functions && npm ci                # functions deps (needed before deploy)
```

Test expectations are derived from `BRACKET_ROUND_POINTS` itself, so a
scoring rebalance can't silently strand them. Neither script is in CI yet
— worth adding to `ci.yml`.

---

## LEAGUE MONEY (2026 edition)

**Contributions** — four players in USD
and three in INR (names redacted in this public copy).
**Total pool: $415 USD + ₹30,000 INR** (computed in-app from
`LEAGUE_CONTRIBUTIONS`).

**Prizes** — 🥇 $360 USD · 🥈 ₹20,000 INR · 🥉 $140 USD. Winner names on
the Dashboard come from the final `rankPlayers()` standings.

---

## TROUBLESHOOTING

- **"Sign-in failed"** — Google provider enabled? Domain authorized?
  (Preview channels need manual domain authorization.)
- **"Missing permissions"** — `firestore.rules` not deployed.
- **Admin tab missing** — sign in as the super admin
  (`admin@example.com`) or a player with `role: 'admin'`.
- **Bracket saves rejected** — `meta/bracketConfig` missing (open the
  Admin tab once) or the bracket is locked.
- **SME Mooz errors** — "Bad message entry": input validation (see
  limits above); "Daily limit reached": 50/day/player in `aiChatUsage`;
  "AI coach is busy": upstream 429/529, retry. Check the function logs —
  they log status codes only, never message contents or the key.
- **CI deploy failed on functions** — the Secret Manager permission
  caveat above; deploy manually and/or grant the role.
- **Sync shows 0 matches / errors** — check `meta/lastSync.error`; add
  `TEAM_ALIASES` entries for API name mismatches.
- **Old UI after a deploy** — clients self-update within ~5 min of
  returning to the tab (post auto-refresh feature); one manual refresh
  covers anything older.
