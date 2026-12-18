# CLAUDE.md

This file is the canonical guidance for Claude Code working in this repo. See `REFACTOR.md` for the deploy shape, the frozen production contracts, and the current refactor plan — read it before touching anything deploy-related.

## Working Style

- Keep changes small and behavior-first.
- Start from the local source of truth: `index.html`, `server.js`, `worker/`, `package.json`, `shared-data.json`, and `worker/wrangler.toml`.
- Protect unrelated local changes. Do not overwrite user work.
- Prefer concise updates and practical verification over broad refactors.

## Project Overview

**Courtly** is a full-featured single-page app (SPA) in `index.html` plus an Express API in `server.js`. It generates fair rotation schedules for racquet-sport matches, then immediately publishes a shareable QR code through the backend.

One codebase serves two deployments, chosen by hostname (`COURTLY_HOSTS` / `IS_COURTLY` in `index.html`). Both are called **Courtly**; they differ only in palette/type and four deliberate feature flags:

| | Trulioo deployment | Courtly deployment |
| --- | --- | --- |
| Palette / type | Trulioo green, Libre Franklin | Scoreboard charcoal + amber, Oswald/Archivo |
| Trulioo logo in header | yes | no |
| Leaderboard (`showLeaderboard`) | yes | no |
| Country labels (`showCountryLabels`) | yes | **never** — the data is real colleague PII |
| Multi-sport (`multiSport`) | no, badminton only | yes |
| Skill-based balancing (`showSkillBalancing`) | yes | no — enforced server-side via `isPublicMode`, not just UI absence |
| Dinner finder (`showDinnerFinder`) | yes | no — 404 server-side via `isPublicMode`, not just UI absence |

The chosen sport is sent by the client and stored server-side on the schedule itself (whitelisted values, not free text, since it renders into the watch view and link-preview cards). Reusing a schedule code without sending the field keeps whatever sport it already had, so an edit can't silently erase it. Schedules generated before this field existed have no sport and fall back to "Rotation".

The country-label row is historical: `player-countries.json` was deleted on
2026-08-30 (it was downloadable from the Render URL), so no country data exists
in either deployment and `SHOW_COUNTRY_LABELS` is `"false"` in both configs.

Two Courtly design decisions that the CSS cannot explain on its own — the token
values themselves live in the 49 `:root[data-brand="courtly"]` rules in
`index.html`, which are the source of truth:

- **Team chips are green and periwinkle, not red/green**, so they stay
  distinguishable under deuteranopia and protanopia.
- **The sport tints only the court-card top border**, never the header. Amber on
  charcoal *is* the brand; recolouring the header per sport would dilute it.

The app features:
- **Fair rotation**: minimizing variance in sit-out counts across players
- **Team fairness**: partner *and* opponent variety (repeat pairings are penalized by how often a pair has already met, and back-to-back rematches cost extra, so nobody gets stuck facing the same person all night), conflict rules to prevent specific players from being on the same team (this does not prevent conflicted players from playing on the same court as opponents — e.g. if A and C conflict, A+B vs. C+D is fine, they just can't be teammates)
- **Player assignment**: 2v2 doubles matches with 1v1 singles for overflow
- **Extensible schedules**: add more rounds on demand via server or client
- **Internationalization**: 6 languages (English, Simplified Chinese, Traditional Chinese, Korean, Hindi, Filipino) with live switching
- **Dark mode support**: theme toggle persisted to localStorage
- **Share & persistence**: generate QR codes to share exact schedules; server archives and can reload them; live sync pushes updates (e.g. extended rounds) to other viewers on the same share code

## Project Shape

- The UI lives in `index.html`. Local Node API compatibility lives in `server.js`.
- The deployed API also has a Cloudflare Worker implementation under `worker/src/index.js`; keep the Node and Worker paths behaviorally aligned — see "Deployment Targets" below for which one is actually live.
- `shared-data.json` is runtime state for the Node path, not source code. Treat its shape carefully.
- `worker/wrangler.toml` is the Worker config and holds the Worker env/binding setup.
- `package.json` wires `start`, `dev`, `test` and `check`; there is no build step and no runtime dependency needed to run the tests. The Worker has its own `worker/package.json` scripts.
- **No frontend dependencies**: pure HTML, CSS, JavaScript — no build step, no npm packages in the SPA.
- **Backend stack**: Express + QRCode + dotenv + cors (minimal, production-ready).
- **Persistent data**: the Node path stores all schedules in `shared-data.json` (auto-created, excluded from git); the Worker path stores schedules/registry/index in Cloudflare KV.

## How It Runs

- The API starts with `npm start` or `node server.js`.
- The server listens on `PORT` and defaults to `5000` (matches `index.html`'s local-dev `API_BASE` target of `http://localhost:5000`).
- `npm run dev` currently aliases `npm start`.
- `.env.example` documents the expected local env shape: `PORT`, `NODE_ENV`, and any Worker-facing flags mirrored for local dev.
- The UI can still be opened directly from `index.html`, but that path does not exercise the API.
- If you need the full app behavior, run the server rather than opening the HTML file directly.
- Alternative local run for the UI only: `python3 -m http.server 8000`, then visit `http://localhost:8000`.

## Architecture

The app is a **single-file, self-contained SPA** with three integrated layers, plus a backend (Express and/or Cloudflare Worker):

### 1. HTML Structure
- Header with title and settings buttons (theme, language, tabs)
- Tab interface: Setup, Schedule, Check-in, Leaderboard
- **Setup pane**: courts input, player management (add/bulk import/demo injection), conflict picker, generate button
- **Schedule pane**: round navigation, court grid, sit-out banner, QR share card, constraint validation panel — kept deliberately minimal; per-player stats live only on the Leaderboard tab, not here
- **Check-in pane**: per-player attendance status (Not arrived/Playing/Left), a global "Edit names" toggle covering every chip at once, an always-visible "+ Add player" row for late arrivals — editable by every viewer, not just the organizer; see "Check-in rewrites the live rotation" below
- **Leaderboard pane**: cross-session stats table (games, sits, sessions, unique partners/opponents) per canonical player, backed by `GET /api/leaderboard`, plus a "Sessions" list and per-player drill-down view backed by `GET /api/sessions` and `GET /api/player/:name` (Worker only)
- **Internationalization**: all user-facing text via `data-i18n` attributes; UI auto-translates on language switch

### 2. CSS Styling
- CSS variables for teal/green palette: `--p` (primary), `--ph` (primary highlight), `--ia` (interactive), `--ok`, `--er` (error), `--wa` (warning), etc.
- Dark mode support: `.dark-mode` class flips text/background colors via CSS custom properties
- Responsive grid for courts: 1–3 columns depending on court count
- Reusable classes: `.card` (container), `.btn-p`/`.btn-s` (primary/secondary buttons), `.pchip` (player chip), `.cx` (conflict chip), `.vrow` (validation row)
- Tables for stats, proper icon sizing with Tabler icons

### 3. JavaScript Logic
**State** (all in global scope):
  - `rawPlayers`, `conflictGroup` (Set), `schedule`, `sitC` (sit-out counts), `pairHistory` (`{partners, opponents, lastOpponents}` — see "Pairing variety" below)
  - `currentLanguage`, `currentLayout`, `currentNc`, `currentRound`
  - QR-related: `currentShareCode`, `currentShareUrl`, `currentQrDataUrl`, `qrSyncToken` (race-condition prevention)
  - Live sync: `currentScheduleRevision`, `currentScheduleStream` (an `EventSource`), `currentScheduleStreamCode`
  - Check-in: `attendance` (per-player status), `demoPlayers` (Set, excludes demo players from the leaderboard/registry)
  - `i18n` object: 6 language branches (en, zh-s, zh-t, ko, hi, fil) with 100+ keys each — Thai (`th`) was added, then removed; do not reintroduce without a fresh instruction

**i18n System**:
  - `i18n` = object with language keys mapping to term dictionaries
  - `t(key, vars)` = lookup + template substitution (e.g., `t('roundOf', {round: 1, total: 10})` → "Round 1 of 10")
  - `translateUI()` = crawl DOM for `data-i18n` attributes and update text/placeholder/title based on `currentLanguage`
  - `setLanguage(lang)` = switch language, save to localStorage, re-render UI + schedule

**Theme & Settings**:
  - `toggleTheme()` / `setTheme(t)` = add/remove `.dark-mode` on body, update icon, persist to localStorage
  - `loadSettings()` = on load, restore saved theme and language from localStorage

**Input Processing**:
  - `parseRawName()` — strips email addresses and role suffixes (e.g., "- Organizer")
  - `computeDisplayNames(list)` — auto-abbreviates to first name or first + last initial if collision exists
  - `parseBulk()` (client) / server-side processing in `/api/profiles` (server)

**Layout Algorithm** (`getLayout(n, nc)`):
  - Given `n` players and `nc` courts, compute court breakdown: doubles (4 per), singles (2 per), subs
  - Greedy search: iterate `s` from 0 up, prefer minimal substitutions
  - Example: 13 players, 3 courts → 3 doubles + 1 sub per round

**Scheduling** (`generateRounds()`, `buildRoundCourts()`):
  - For each round: shuffle players, sort by sit-out count, extract `layout.subs` lowest-count players
  - `buildRoundCourts()`: deterministic clique-first greedy matching (see "Key Algorithms" below) — no random-restart search
  - Repeat pairings are discouraged via `pairHistory` cost, not a hard "used team" exclusion — see "Pairing variety" below
  - Fair rotation: ensures sit-out count variance ≤ 1 (optimal fairness)

**Display**:
  - `renderSchedule()` — show current round's courts with dynamic grid columns; also calls `renderValidation()` and `renderCheckIn()`
  - `renderValidation()` — constraint panel (conflicts, repeats, sit-out fairness, summary)
  - `loadLeaderboard()` — fetches `GET /api/leaderboard` and renders the cross-session stats table (games, sits, sessions, unique partners/opponents) on the Leaderboard tab; this replaced an earlier per-schedule stats table that used to live on the Schedule pane
  - All text driven by `i18n` keys

**Share & Sync**:
  - `syncShareQr()` = POST to `/api/schedule`, receive QR data URL and share code, display immediately
  - QR link includes share base URL (handles file:// → production URL swap)
  - `shareSchedule()` = call `/api/schedule/share` to mark schedule active, show confirmation
  - "Share to watch" = call `POST /api/watch/current` to pin this schedule code to the permanent `/w/current` watch pointer — a separate, deliberate action from the regular share link, since the watch pointer should only move when a person presses this, not on every generate/extend/edit
  - `loadScheduleFromCode(code)` = fetch `/api/schedule/:code`, reload players + schedule + stats
  - `applyScheduleSnapshot()` = apply a fetched/streamed schedule snapshot to local state, optionally preserving the viewer's current round
  - Live sync opens an `EventSource` against `/api/schedule/:code/stream` so all viewers on the same share code receive pushed updates (e.g. another user extending the schedule) without polling; each viewer stays on their current round index rather than jumping to the end

**Conflict & Team Validation**:
  - `conflictPair(a, b)` — returns true if both players in `conflictGroup`
  - `teamOk(t)` — rejects a team (one side of a court) if any pair within it has a conflict; this is only ever evaluated per-side, never across the two teams sharing a court, so conflicted players can face off as opponents, just not partner up
  - `teamKey(t)` — canonical team ID (sorted player names joined by `|`), used by `renderValidation()` to flag an exact team repeated across rounds

## Key Algorithms

**Layout computation** (`getLayout(n, nc)`, in both client and server):
- Given `n` players and `nc` courts, determine the court configuration that fits all players fairly
- Strategy: prefer full doubles courts (4 per) + minimal singles (2 per) + few subs
- Greedy search: iterate substitution counts `s` from 0 up; return first valid configuration
- Example: 13 players, 3 courts → 3 doubles (12 in play) + 1 sub per round
- If no perfect fit exists, falls back to maximizing doubles with overflow subs

**Team generation via clique-first greedy matching** (`buildRoundCourts`, `matchPartnersRespectingConflicts`, `greedyMatch`):
- **History (Aug 2026)**: the algorithm used to be a stochastic search — `MAKE_TEAMS_ATTEMPTS` (600) random shuffles, scored by conflict violations (×1000, to dominate everything else) plus `repeatCost()`, keeping the best of the batch. That constant was never tuned against a benchmark; it was a fixed literal since the project's very first commit and only ever rationalized after the fact. It was replaced with a deterministic construction that both guarantees zero conflict violations (when mathematically feasible) and minimizes partner/opponent repeats directly, instead of hoping enough random attempts stumble onto a good one.
- **`greedyMatch(items, costFn)`**: a generic greedy minimum-cost perfect matching over an even-length list. Builds every candidate pair, shuffles first (so equal-cost ties vary run to run), stable-sorts by cost ascending, then greedily accepts the cheapest pair whose both items are still free. Not a guaranteed-optimal assignment (true optimality needs a full blossom algorithm), but effective for our small squared costs and runs once instead of hundreds of random restarts.
- **`matchPartnersRespectingConflicts(activePl, hist, conflictGroup)`**: the single global conflict group behaves like one "no two of these may be teammates" clique. This function matches clique members to non-clique partners *first*, while non-clique supply is still plentiful, which is what actually guarantees zero conflict violations whenever a valid pairing exists (a plain unconstrained greedy pass can paint itself into a corner and force an avoidable violation purely from bad candidate-order luck). A violation is only possible when the clique is larger than half the active doubles pool (`k > n/2`) — genuinely infeasible to avoid, not an algorithm bug.
- **`buildRoundCourts(activePl, layout, hist, conflictGroup)`**: splits the shuffled active pool into the singles slots and the doubles pool; runs `matchPartnersRespectingConflicts` on the doubles pool to form partner-pairs; then runs `greedyMatch` again on those partner-pairs (cost = summed cross-pair opponent-repeat cost) to decide which pairs face each other on a court, and separately on the singles pool (cost = opponent-repeat cost directly, since singles has no partners and no conflict restriction) — layering the same opponent-variety cost function from the old scoring on top of the deterministic partner construction.
- **Skill-based balancing (Trulioo only, `BRAND.showSkillBalancing`)**: a 3-tier rating per player (1=Beginner, 2=Intermediate, 3=Advanced, defaulting unset players to 2), set per-session via a cycle button on each player chip (`cycleSkill`, `getSkill`, `playerSkills` map) — not persisted by player identity, re-entered (or left at default) each time a roster is built. Feeds three additive, squared cost terms into the existing `greedyMatch` pipeline, same weight scale as the repeat-pairing costs (`SKILL_COMPLEMENT_WEIGHT`, `SKILL_TEAM_BALANCE_WEIGHT`, `SKILL_SINGLES_WEIGHT`, all currently `1`): reward pairing dissimilar-skill doubles partners together (strong+weak), minimize the skill-sum difference between the two teams facing each other on a court, and penalize skill dissimilarity between singles opponents. Conflicts remain absolute and always outrank skill. Courtly never sends skill data and the Worker also rejects it via `isPublicMode`, so Courtly's output is unaffected. **Known limitation**: `SKILL_SINGLES_WEIGHT` has no observable effect today — `getLayout()` never produces more than one singles court per round, so the singles pool handed to `greedyMatch` is always exactly 2 players with no pairing choice to influence; it's kept correct and harmless for if that ever changes. This replaced an earlier skill-tier feature with the same rating concept but a different cost shape (balance court totals only, no partner-complementary or singles term), which was removed (Aug 2026) and then reinstated with this richer cost model — see "Conflict & Team Validation" above for how conflicts stay the sole hard restriction.

**Pairing variety** (`pairHistory`, `recordRound`):
- `createPairHistory()` returns `{ partners: Map, opponents: Map, lastOpponents: Set }`, counting how many times each pair has been teammates and how many times they have faced each other. It is derived state — never persisted in the schedule JSON — and is rebuilt by replaying rounds (`rebuildSchedulingState()` in the SPA, and the extend handlers in both backends).
- Cost per pair is **squared** in the number of prior meetings (`n² × REPEAT_PARTNER_WEIGHT` for teammates, `n² × REPEAT_OPPONENT_WEIGHT` for opponents), fed straight into the `greedyMatch` cost functions above. Squaring matters: a flat/binary penalty stops discriminating once every combination has been used once.
- Facing the same opponent in the immediately preceding round costs an extra `CONSECUTIVE_OPPONENT_WEIGHT`, because a back-to-back streak is what players actually notice and report. Locked in by `tests/scheduling.test.js`.

**Fair sit-out rotation** (`sitC` tracking):
- Before each round, sort shuffled players by current sit-out count
- Extract bottom `layout.subs` players as this round's subs (lowest-count = fairest)
- Increment their sit-out count
- Result: variance in sit-out count ≤ 1 (provably optimal for uniform rotation)

**Bulk import parsing** (`parseRawName`, `parseBulk`, `injectDemoPlayers`):
- `parseRawName()` — regex-strip emails (anything after @) and role suffixes (- Organizer, etc.)
- `parseBulk()` — split textarea by newlines, normalize to Title Case, deduplicate
- `injectDemoPlayers()` — generate "Demo Player N" names with localized suffix, preserve real names

## Backend Endpoints

- `POST /api/schedule` — Generate schedule, return `{ scheduleCode, shareUrl, qrDataUrl, schedule }`
- `GET /api/schedule/:code` — Fetch archived schedule
- `GET /api/schedule/:code/og.png` — (Worker only) Render a 1200×630 PNG link-preview card (round 1's court matchups, the roster) for `:code`, via `worker/src/og-card.js` and `workers-og`. Falls back (302) to the static `og-trulioo.png` asset if the schedule/code is unresolvable or anything in the render throws. Deliberately absent from the SPA — linked only from `trulioo-entry.js`'s landing-page meta tags — so it is allowlisted in `UNCALLED_BY_SPA` in `tests/api-contract.test.js`. See "Durable 'current' share link" below for how Trulioo's actual shared link reaches this.
- `GET /api/schedule/:code/stream` — Server-Sent Events stream for live schedule sync (pings every `SSE_PING_MS`, pushes updated schedule snapshots to connected viewers)
- `POST /api/schedule/:code/extend` — Extend schedule with new rounds; `{ count = 5 }`
- `POST /api/schedule/share` — Mark schedule active by code + organizer name
- `POST /api/profiles` — Save player list to persistent storage
- `GET /api/data` — Load current/default player list
- `GET /api/leaderboard` — (Worker only) Aggregate games/sits/sessions/unique partners & opponents per canonical player across every schedule in the schedule index
- `GET /api/sessions` — (Worker only) List schedule-index entries (date, code, player count), newest first — backs the Leaderboard tab's "Sessions" drill-down view
- `GET /api/player/:name` — (Worker only) One canonical player's cross-session stats: sessions, games, sits, ranked partners/opponents, and `neverPartnered` (everyone they haven't been teamed with yet) — backs the Leaderboard tab's per-player drill-down view
- `POST /api/watch/current` — (Worker only) Pin a schedule code to the permanent `/w/current` watch pointer ("Share to watch"); deliberately separate from the `current_schedule` key so the watch link doesn't follow in-progress generate/extend/edit activity. See "Multi-tenant group scoping" below for how `group` applies here.
- `GET /api/dinner/restaurants` — (Worker only, Trulioo only — 404 under `isPublicMode`) List restaurants near Badminton Vancouver, backing the Dinner tab; `?visited=1` returns the already-been-to list instead of the default not-yet-visited one
- `POST /api/dinner/restaurants` — (Worker only, Trulioo only) `{ name, alreadyBeenHere }` — resolves the name via a SerpApi Maps lookup, rejects (400) if unresolvable or more than a 20-minute drive away, stores/updates the entry
- `POST /api/dinner/restaurants/:id/visit` — (Worker only, Trulioo only) Mark a restaurant visited; 404 if the id isn't found
- `GET /health`, `GET /api/health` — Health check (uptime monitoring)
- `GET /w/:code` — (Worker only) Watch view. Server-rendered, no JS beyond a small inline Prev/Next/extend script, sized for a ~184px Apple Watch screen. `?r=N` picks a round (clamped); `?me=Name` highlights that player's own court with the ticket-stub card treatment (`.trow.mine`) without switching views; `?p=Name` instead replaces the whole page with that one player's whole night, one line per round, matched case-insensitively against the roster and falling back to the round view if the name is not on it; `?fmt=txt` returns the same round/whole-night data as plain text; `?fmt=players` returns the roster, one name per line, for a Shortcut's "pick name" picker step (see "Apple Watch Shortcut" below). Accepts the `current` pseudo-code under the same rule as `handleGetSchedule` — resolved on Trulioo, 404 on Courtly, where `saveCurrentSchedule` never writes the key. Deliberately absent from the SPA, so it is allowlisted in `UNCALLED_BY_SPA` in `tests/api-contract.test.js`.

## Check-in rewrites the live rotation — handle with care

A check-in change is not an annotation. It calls `regenerateUpcomingRounds()`,
which rebuilds the remaining rounds and `syncShareQr()`s the result, so the Worker
pushes it over SSE to every phone holding the share link.

**Check-in is deliberately open to every viewer**, not just the organizer: the
person best placed to mark "I'm leaving early" is the player themselves, from
their own phone, and a late arrival should be able to add themselves. `isSharedView`
gates the Setup tab only — it must not be used to gate check-in. A lockdown was
tried (v1.21.0) and deliberately reverted in v1.22.0.

That openness is only safe because of two rules, both pinned by
`tests/check-in.test.js`, which test them from the viewer's seat specifically:

- **The round in play is never rebuilt.** `keepCount` is `currentRound + 1`, not
  `currentRound` — `currentRound` is the round on court *right now*, so rebuilding
  it moves players mid-game.
- **Shrinking the roster is confirmed first.** Marking someone as left prompts with
  the player and the exact round range about to be rebuilt (`confirmPlayerLeft`),
  and nothing is mutated until the answer comes back yes. With the tab open to
  everyone, **this confirm is the only thing between a stray tap and a rewritten
  evening** — do not remove it, and do not let it fire after the mutation.

These exist because of a real incident (BADM-33VE, 2026-11-18): eight players, two
courts, nobody left early, but one stray tap on a chip — on a phone that had only
scanned the QR — silently rebuilt rounds 6-15 as a seven-player rotation for the
whole group, with no confirmation and no undo.

## Durable "current" share link

`?scheduleCode=current` is a stable, reusable link that always shows whichever schedule is presently active — before Wednesday noon it's last week's, and once a manual share publishes a new one, the same link reflects it automatically, without regenerating a new QR/link each week:

- Backend: `GET /api/schedule/current` and its `/stream` variant special-case the literal string `current` as a pseudo-code in `handleGetSchedule`/`handleScheduleStream` (`worker/src/index.js`) — it resolves via `loadCurrentSchedule()` (the same KV pointer `saveCurrentSchedule()` writes on every share/auto-import) instead of a real per-schedule KV key. Live SSE streaming isn't supported for the literal `current` pseudo-code itself (there's no single Durable Object room for a moving target); `handleScheduleStream` returns a 400 for it.
- Frontend (`index.html`): loading `?scheduleCode=current` sets `isCurrentLinkMode`, displays a stable `?scheduleCode=current` link/QR (`applyCurrentLinkShareDisplay()`) instead of the underlying schedule's own ephemeral code/link, and polls `GET /api/schedule/current` every `CURRENT_LINK_POLL_MS` (45s) via `pollCurrentSchedule()`. If the underlying `code` changes (a new week's schedule was published), it re-applies the snapshot from round 0 and reconnects the SSE stream to the new code; if only the revision changed (e.g. rounds extended), it preserves the viewer's current round. Regular per-code links (e.g. a specific `BADM-XXXX` share) are unaffected and keep their original one-time SSE-only behavior.
- A "Last updated" line (`renderLastUpdated()`, sourced from `schedule.updatedAt`/`generatedAt`) is shown under the round navigator for every loaded schedule (not just `current` mode), so viewers can tell at a glance whether they're looking at a fresh pull.

## Apple Watch Shortcut (`shortcuts/`)

`shortcuts/Courtly Rotation.shortcut` is a signed Apple Shortcut that drives `/w/:code` from the watch face, since Apple Watch has no Safari — see the comment at the top of the "Watch view" section in `worker/src/index.js` for why that route exists as server-rendered markup/text instead of the SPA. The shortcut's 7 steps: **Get Contents of URL** (`?fmt=players`) → **Split Text** (by New Lines) → **Choose from List** ("Who are you?") → **URL Encode** → **Set Variable** `ChosenName` → **Text** (builds `https://trulioo.courtly.ryanxu.dev/w/current?me=<ChosenName>`) → **Open URL**.

**Hard-won gotcha, pin this before touching the shortcut again**: in a Shortcuts `.wflow`/`.shortcut` plist, leaving an action's input parameter (e.g. `WFInput`) unset does **not** implicitly chain to the immediately preceding action's output, even though the macOS Shortcuts editor's inline sentence display can make it look that way. An unset input actually resolves to nothing, rendered in the editor as the bare placeholder word **"Input"** rather than a connected chip — and this looked identical in testing to a working connection right up until the shortcut actually ran, which is how an earlier version shipped with every step "connected" by omission and failed on the real watch with **"No URL specified"** (`Open URL` never received anything). The fix, and the only reliable mechanism: every producing action needs an explicit `"UUID": "<uuid>"` key in its own `WFWorkflowActionParameters`, and every consuming action must reference it explicitly: `"WFInput": {"Value": {"Type": "ActionOutput", "OutputUUID": "<uuid>", "OutputName": "<label>"}, "WFSerializationType": "WFTextTokenAttachment"}`. Confirmed by re-inspecting the editor after the fix: resolved references show a real chip with a resolved label (e.g. "Set variable ChosenName to *URL Encoded Text*"), not the bare "Input" placeholder.

**How this was verified without a physical watch**, since `shortcuts run <name>` hung indefinitely in this sandboxed environment on every attempt (even a trivial one-action shortcut, pointing at an environment/TCC restriction rather than anything about the workflow itself) and `screencapture` is blocked here too (`could not create image from display`):
- Build the plist with `plistlib` (Python), `plutil -lint` it, then `shortcuts sign --mode anyone --input x.wflow --output x.shortcut` (the macOS `shortcuts` CLI; `shortcuts sign` also silently fails if the input/output path contains spaces or parentheses — sign under a plain filename, then rename the output file afterward).
- `open x.shortcut` triggers the Shortcuts app's "Add Shortcut" confirmation; sending a `Return` keystroke via `osascript`/System Events (`tell application "System Events" to tell process "Shortcuts" to keystroke return`) accepts it non-interactively.
- `shortcuts view <name>` opens the real editor; querying `description of (entire contents of (scroll area 1 of splitter group 1 of window <name>))` via System Events reads back each action's resolved sentence (e.g. `"Get contents of ⁨https://.../w/current?fmt=players⁩"`), which is what caught the "Input" vs. real-chip distinction above. This is static-structure verification, not an execution trace — still no substitute for testing the actual deliverable on the real device.
- A `.shortcut` file's **display name comes from its filename at sign/import time**, not anything stored in the signed payload — confirmed by renaming the output file before `open`-ing it and seeing the new name appear in `shortcuts list`. Renaming inside the Shortcuts app (`File > Rename…`) only updates that one imported library copy; it does not change the file already sitting in `shortcuts/`. To ship a renamed file, rename the file itself — copying/renaming does not touch or invalidate the signed contents.
- There is no reliable deletion path from this environment: the `shortcuts` CLI has no delete subcommand, Shortcuts.app's AppleScript dictionary only exposes `run` (a generic `delete shortcut "name"` returns success but does nothing), and UI automation to click a delete control is fragile enough that one attempt closed the whole app window as a side effect without deleting anything. Importing for inspection during iteration is expected to leave throwaway test shortcuts behind (likely synced to other devices on the same iCloud account via this Mac) — delete them by hand in the Shortcuts app.
- Icon customization (glyph + color) has no scriptable path either — no menu item exposes it in `File`/`Edit`, and it requires clicking the icon swatch directly, which is not reliably locatable without screen-capture access. Leave this to a human tapping the icon in the app.

**Known platform ceiling**: watchOS's embedded WebKit (whether reached via a Shortcut's `Open URL` or regular Safari) has never implemented the Web Vibration API (`navigator.vibrate()`) — there is no way to trigger per-tap haptic feedback from this page. The only haptic that exists in this flow is the one watchOS fires automatically when the Shortcut itself finishes running, and that happens *before* the page is shown (`Open URL` hands off to the embedded view, ending the Shortcut's own execution) — nothing to hook per-tap feedback into without a native watchOS app, which is a different project from this one.

The watch page's visual design (ticket-stub cards for every court via `.trow`/`.tbar`/`.who`/`.vs`, sitting-out pinned in a fixed `#footer`/`#subsbar` instead of scrolling with the court list, and `:active`-state tap animation with the default WebKit tap-highlight suppressed on `nav a`/`.alt`) lives in `watchPage()` in `worker/src/index.js`. `tests/watch-route.test.js` exercises `handleWatchView` as an actual HTTP route (the other watch test file, `tests/watch-view.test.js`, only covers the extracted pure helpers) and pins the two contracts the Shortcut depends on: `?fmt=players` → one name per line, and the `?me=` round view → the ticket-stub markup.

## Trulioo dynamic link-preview card (Worker only, Trulioo only)

Forwarding a Trulioo rotation link shows round 1's court matchups and the roster, not a static generic image. Render's static hosting has no server-side logic, so it can never vary a card per request — the shared/copied link moves to the Worker's own domain instead (`?scheduleCode=X` keeps the same shape, just a different host), which can:

- `worker/wrangler.toml`'s `main` is `src/trulioo-entry.js`, a thin wrapper around the shared `worker/src/index.js` app (mirrors `courtly-entry.js`'s wrap-and-fall-through shape, minus the SPA-rewriting part, since Trulioo's SPA lives on Render, not in the Worker). It intercepts `GET`/`HEAD` on `/`/`/index.html`: a well-formed `?scheduleCode=` (including the literal `current` pseudo-code) gets a tiny server-rendered page with schedule-aware `og:`/`twitter:` tags and a `<meta http-equiv="refresh">` that bounces real browsers on to the real Render app within a moment; anything else (no code, an unresolvable code) redirects straight there. Everything else falls through to the shared app unchanged.
- The card image itself is `GET /api/schedule/:code/og.png` (registered on the shared app, so technically also reachable on Courtly, though Courtly's own card stays static/text-only and never links to it) — `worker/src/og-card.js` shapes the schedule into card data and HTML, `workers-og` (Satori-based) rasterizes it. Every `<div>` in that HTML declares `display:flex`, even empty ones and ones with a single text child — `workers-og`'s HTML-string parser always hands Satori a non-string `children` value, which trips Satori's "more than one child needs explicit display" check regardless of actual count. `workers-og` also renders lazily inside a `ReadableStream`, after the route handler's `Response` is already constructed, so the handler buffers the image (`await image.arrayBuffer()`) before returning — otherwise a render failure would ship as a truncated 200 instead of the designed 302-to-static-asset fallback.
- Card HTML sanitizes player names by stripping `<`/`>` only, not by HTML-entity-escaping — `workers-og` parses with Cloudflare's `HTMLRewriter`, which reads text content verbatim and does not decode character references, so escaping `'`/`"`/`&` would rasterize the literal entity text (`O&#39;Brien`) instead of the real character.
- `index.html`'s `getShareBaseUrl()` is brand-aware: Courtly keeps `location.origin` (same-origin Worker+frontend, unchanged); Trulioo returns the Worker's custom domain instead of `location.origin`, except on `localhost`/`127.0.0.1` where local testing still points at whatever's actually running.
- See `docs/superpowers/specs/2026-11-26-trulioo-link-preview-card-design.md` for the full design rationale (why Render can't do this itself, and the options considered).

## Player Identity & Leaderboard (Worker only)

Cross-session stats require a stable player identity, since names are otherwise just free-floating strings with no link between weeks:

- `PLAYER_REGISTRY_KEY` (`players:registry` in KV) maps a normalized key (`normalizePlayerKey`: trim/lowercase/collapse whitespace) to `{ name, firstSeen, lastSeen }`. The **first-seen spelling wins** as the canonical display name (`canonicalPlayerName`). `registerPlayers()` is called on every schedule generation via `handleGenerateSchedule`, so the registry stays current without a separate sync step.
- `SCHEDULE_INDEX_KEY` (`schedules:index` in KV) is an append-only list of `{ code, date, playerCount, source }` pointers, written alongside every generated schedule. This lets `/api/leaderboard` walk history without scanning the whole KV namespace.
- `handleLeaderboard` loads the index, loads each referenced schedule, and aggregates per canonical player: `games`, `sits`, `sessions` (distinct schedules appeared in, whether played or sat out), `uniquePartners`, `uniqueOpponents`.
- The frontend surfaces this via a third "Leaderboard" tab in `index.html` (`loadLeaderboard()`), reusing the existing `.stats-tbl` styling.
- **Known gap**: `server.js` (the Express/Render backend) does **not** have any of the player registry, schedule index, or leaderboard code — this was only built into the Cloudflare Worker (`worker/src/index.js`), which is the actual production backend. If `server.js` is ever brought back into active use, this logic needs to be ported over.
- The Leaderboard tab has two drill-down views on top of the main table: a "Sessions" list (`GET /api/sessions`, index entries only, no schedule loads, so it stays fast) and a per-player view (`GET /api/player/:name`, including `neverPartnered` — the whole point of the app's variety optimization is surfacing who you *haven't* played with yet). Both display first names only (via `computeDisplayNames`, same collision-abbreviation logic as the roster), while full names stay in the data since `/api/player/:name` still looks up the canonical name.

### Multi-tenant group scoping (Worker, Courtly public mode only)

The Courtly deployment is a public, multi-tenant surface: any group of players can use it, so leaderboard/session/watch data must stay scoped to the group that generated it, or one group's names and rotations would leak into another's. Trulioo is single-tenant and never sends a group, so it is unaffected.

- The client (`index.html`) mints a random `currentGroup` ID the first time a Courtly user shares a schedule, persists it to `localStorage['group']`, and carries it as `?group=` on every share link, the watch link (`&g=`), and every read against `/api/leaderboard`, `/api/sessions`, and `/api/player/:name` (`groupParam()`). A recipient opening a shared link picks up the sender's group from the URL before their own localStorage value, so everyone on the same rotation reads the same scoped data.
- The Worker's `filterIndexByGroup(index, group)` is the scoping primitive: a falsy group returns only ungrouped entries (preserving Trulioo's pre-group behavior exactly), a given group returns only entries tagged with it. It filters the schedule index, which is also age-filtered by `SCHEDULE_TTL_SECONDS` first.
- `handleGenerateSchedule` writes `group` onto the schedule-index entry only in public mode (`isPublicMode(env)`); Trulioo entries never carry the field.
- `GET /api/data` returns an empty player list in public mode rather than the namespace-global `profiles.players` registry, for the same leak-prevention reason.
- The watch pointer (`POST /api/watch/current`) is keyed per group in public mode (`watch:current:<group>`) instead of the single namespace-wide `watch:current` key Trulioo uses; a public-mode request with no group is refused (400) rather than silently falling back to a shared key.

## Dinner Finder (Worker only, Trulioo only)

A standing, shared list of restaurants near Badminton Vancouver (110-13100
Mitchell Rd, Richmond) the group hasn't tried yet, surfaced on a "Dinner" tab
(`BRAND.showDinnerFinder`) so there's no post-game scramble to find somewhere
open and new.

- `DINNER_RESTAURANTS_KEY` (`dinner:restaurants` in KV) holds the full list as
  `{ id, name, address, cuisine, distanceMeters, driveMinutes, rating, reviews, visited }`
  (`rating`/`reviews` come straight from SerpApi's Maps search result and are
  `null` if SerpApi didn't return them; re-adding an existing entry refreshes
  them, same as it refreshes `visited`)
  entries — one flat array, no per-schedule scoping, since it's one list for
  the whole group regardless of which week's schedule is active.
- Adding a restaurant (`POST /api/dinner/restaurants`) is the only place a
  SerpApi call happens — a Maps-engine search resolves the name to an address/
  cuisine/coordinates, then a Directions-engine call gets drive time from the
  venue; anything over a 20-minute drive is rejected (400), never stored. The
  Dinner tab itself (`GET /api/dinner/restaurants`) just renders whatever's
  already in KV — no live query on view.
- Re-adding a restaurant already in the list (matched by SerpApi's place id)
  updates its `visited` flag instead of creating a duplicate row.
- `POST /api/dinner/restaurants/:id/visit` flips an entry to visited (still no
  undo endpoint — once visited, only `?visited=1` surfaces it again, read-only).
- The Dinner tab has two views, toggled client-side (`setDinnerView('active'
  |'visited')`, mirroring `setLeaderboardView`'s pattern): "not yet tried"
  (default) and "already been" (`?visited=1`) — read-only, no check-off button.
  Both render as `.dinner-row` stacked cards, not a `.stats-tbl` table, since a
  5-column fixed-layout table squeezes unreadably on a phone; each row links
  out to a Google Maps search built client-side from the stored name+address
  (`https://www.google.com/maps/search/?api=1&query=...`) — no extra SerpApi
  field or KV schema change needed for that, since name+address were already
  stored for every entry. A `#dinner-sort` select (distance/rating/name) sorts
  client-side after fetching — the list is small enough (dozens of entries,
  not hundreds) that there's no reason to push sorting server-side. Missing
  ratings (SerpApi returned none) sort last under "rating", not first, since
  `null` is treated as lower than any real rating, never as zero.
- All three endpoints 404 under `isPublicMode(env)` — Courtly never gets this
  data, same enforcement pattern as the Leaderboard/group-scoping above.
- The SerpApi key is a Worker secret (`SERPAPI_KEY`, set via `wrangler secret
  put`), never in `wrangler.toml` and never sent to the client.

## Frontend Behavior

- The scheduler UI is self-contained in one file, including CSS and JavaScript.
- The core behaviors are fair sit-out rotation, 2v2 doubles with 1v1 singles overflow, conflict-group avoidance for same-team pairings, and schedule extension by 5 rounds.
- There is a demo helper in the UI that can append fake players for presentations or screen recordings.
- When a rotation is generated or extended, the UI immediately publishes the exact schedule to the API and shows a share QR/code card.
- The main state lives in browser memory, so refreshes reset the UI state (shared/archived schedules can be reloaded via `?scheduleCode=...`).

## Development Notes

- **i18n patterns**:
  - All UI text in `i18n` object; no hardcoded strings except for URLs/codes
  - Use `data-i18n="key"` attributes on HTML elements; `data-i18n-type="placeholder"` for inputs
  - Call `t(key, {vars})` for dynamic text (plurals, counts, names)
  - Language/theme changes persist to localStorage and trigger full re-render
- **Conflict rules**: optional; designed for preventing specific player pairings from being teammates (e.g., workplace conflicts) — does not restrict which players can share a court as opponents
- **Schedule extensibility**: "Add 5 more rounds" via `extendSchedule()` either calls `/api/schedule/:code/extend` (if QR exists) or generates rounds locally
- **QR/Share flow**:
  - Generation → `syncShareQr()` POSTs to `/api/schedule`, receives code + QR data URL + share URL
  - Sharing → `shareSchedule()` marks schedule active server-side
  - Reload → URL param `?scheduleCode=...` loads from `/api/schedule/:code`
  - Live sync → viewers on the same share code hold an SSE connection to `/api/schedule/:code/stream` and re-apply the schedule snapshot as it changes
- **Display names**: auto-abbreviated when first names collide (e.g., "John Doe" & "John Smith" → "John D." & "John S.") to save space
- **Race condition protection**: `qrSyncToken` increments on each `syncShareQr()` call; old responses discarded if a new sync starts. Similarly, `currentScheduleRevision` guards against applying stale streamed snapshots.
- **Team identity** via `teamKey(t)`: canonical form is `"player1|player2|..."` (sorted); used only by `renderValidation()`'s repeat-pairing check, not by the generator itself, which discourages repeats through `pairHistory` cost instead of a hard exclusion set
- **i18n template substitution**: `t('roundOf', {round: 1, total: 10})` replaces `{round}` and `{total}` in the i18n key's string
- **UI state synchronization**:
  - `renderAll()` → calls `syncPlayerCountries()`, `syncAttendance()`, `renderPlayers()`, `renderConflictPicker()`, `updateHint()`, `renderCheckIn()`
  - `renderSchedule()` → calls `renderValidation()` and `renderCheckIn()`
- **Shorthand CSS classes**: `.cx` (conflict chips), `.pchip` (player pills), `.vrow` (validation row), `.pa`/`.pb` (team A/B badges)
- **Error messages in i18n**: all error strings (e.g., `errorNeedMore`, `errorLayout`) support template vars for pluralization and counts

## Testing

**Automated regression suite** for the scheduling algorithm — `npm test` (Node's built-in runner, no dependencies to install):

- `tests/scheduling.test.js` asserts the invariants that matter: no pair gets stuck facing each other round after round, opponents/partners are spread across the roster, sit-out counts stay within one round of each other, conflict-group players never end up as teammates, every round covers every player exactly once, and pair history survives schedule extension.
- Every test runs against **all three** implementations of the algorithm (the SPA's inline script, the Worker, and the Express server), plus an explicit check that identical seeds produce identical schedules in all three. This is what enforces the "keep the Node and Worker paths aligned" rule mechanically instead of by memory.
- `tests/check-in.test.js` covers the check-in tab's power over a live rotation (see "Check-in rewrites the live rotation"). It extracts the real `renderCheckIn`, so it asserts the rendered markup too, not just the state transitions.
- `tests/watch-route.test.js` exercises `handleWatchView` as an actual HTTP route (stubbing `loadSchedule`/`loadWatchPointerSchedule` instead of real KV), pinning the two contracts the Apple Watch Shortcut depends on — see "Apple Watch Shortcut" above. `tests/watch-view.test.js` covers the same file's extracted pure helpers instead (row-building, text formatting), not the route.
- `tests/helpers/load-scheduler.js` lifts the scheduling functions out of each source and runs them in a `node:vm` sandbox with a seeded PRNG. It extracts rather than imports because `index.html` is intentionally a self-contained single file with no build step, and importing the backends would pull in express/hono and start a listener. Extraction is strict: renaming or deleting a scheduling function fails the suite loudly rather than silently skipping coverage.
- Failures are reproducible — assertion messages carry the seed and the offending numbers.
- If you change the scoring weights, expect to re-measure; thresholds are set from observed behavior with margin, and are wide enough to distinguish real regressions from seed noise.
- **CI**: `.github/workflows/ci.yml` runs `npm run check` (syntax) and `npm test` on pushes to `main`, on pull requests, and on demand.

Validation is also built into the UI:
- **Constraint panel** (`renderValidation()`) shows real-time:
  - ✓/✗ Team conflict violations (if any paired players in `conflictGroup` end up as teammates)
  - ✓/✗ Repeated team pairings (any team used twice)
  - ✓/✗ Sit-out fairness (range of sit-out counts; fair if max − min ≤ 1)
  - Summary: total rounds, court count, format (e.g., "3×2v2 + 1×1v1")
- **Leaderboard tab** (`loadLeaderboard()`) tracks per-player games, sits, sessions, unique partners, unique opponents — cross-session, not per-schedule
- **Manual testing approach**: add players, set conflicts, generate, visually inspect the validation panel and (separately) the Leaderboard tab

## Versioning

The app shows its version in a small label under the header title ("Internal Tools · vX.Y.Z"), so it is visible at a glance that the app is maintained. There is no build step, so the version is not read from `package.json` at runtime — it is a plain `APP_VERSION` constant in `index.html`.

- **Source of truth**: bump `APP_VERSION` in `index.html`, `version` in `package.json`, and `version` in `worker/package.json` together, on every meaningful change. They should always match.
- **Scheme**: semantic versioning (`MAJOR.MINOR.PATCH`) — patch for fixes and small tweaks, minor for new user-facing features, major for a breaking change to the schedule data shape or a public API endpoint.
- **History note**: the project had no formal versioning before `1.6.0` — no git tags, and `package.json` had been stuck at the npm-init default (`1.0.0`) since the very first commit. `1.6.0` is a reconstruction from the commit history's feature milestones (share/QR, i18n, dark mode, Cloudflare Worker migration, brand redesign ≈ 1.0; cal.com auto-import + leaderboard ≈ 1.1; manual round editing ≈ 1.2; check-in/attendance ≈ 1.3; skill-tier balancing ≈ 1.4; the pairing-fairness overhaul + skill-tier removal + regression suite ≈ 1.5; the Setup-hiding/check-in-rename/15-round-default batch ≈ 1.6), not a set of real historical releases.

## Verification

- **Any change to the scheduling algorithm must pass `npm test`**, and the fix must be applied to all three copies (`index.html`, `worker/src/index.js`, `server.js`) — the suite fails if they diverge.
- For frontend-only edits, do a quick browser check of the changed behavior.
- For `server.js` changes, prefer a syntax check plus a local run:
  - `node -c server.js`
  - `npm start`
- For `worker/src/index.js` changes, run `node --check worker/src/index.js` before deploying, or `cd worker && npm run check` / `cd worker && npm run dev` if available.
- `npm run check` syntax-checks both backends in one step.
- If you change JSON persistence, verify the saved file still loads with the existing schema.

## Deployment Targets

- The repo has a deployed static site (frontend) and a separate production API. Confirm which backend is actually live before assuming `server.js`/Render is authoritative — as of this writing the frontend's `API_BASE` points at the Cloudflare Worker, not the Render-hosted `server.js`. The Trulioo build reaches it at `https://trulioo.courtly.ryanxu.dev` (a custom domain added 2026-11-22; this retired the old `badminton-scheduler-api.rxlab.workers.dev` subdomain — a branch that changed `worker/wrangler.toml` for this landed without a matching `index.html`/`API_BASE` update, which broke every Trulioo API call until caught and fixed 2026-11-26). Keep `worker/wrangler.toml` and `worker/src/index.js` aligned with live behavior, and remember `API_BASE` in `index.html` is the other half of that contract — see REFACTOR.md.
- `worker/wrangler.toml`'s `main` is `src/trulioo-entry.js` (since 2026-11-27), not `src/index.js` directly — `trulioo-entry.js` wraps the shared app and adds the Trulioo-only dynamic link-preview card (see "Trulioo dynamic link-preview card" above). The route surface (`createWorkerApp()`'s routes) still lives entirely in `worker/src/index.js`.
- If the app is meant to use `server.js` in production instead, deploy it as a Render web service rather than a static site.
- If only the UI is being published, keep the frontend host aligned with `index.html` and the repo root.
- If deploying the Worker, watch for Durable Object migration format issues (the free plan requires `new_sqlite_classes` rather than the default classes migration).
