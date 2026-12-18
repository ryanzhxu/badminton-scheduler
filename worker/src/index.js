import QRCode from './qrcode-svg.js';
import { ImageResponse } from 'workers-og';
import { buildOgCardData, renderOgCardHtml } from './og-card.js';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};
const SSE_PING_MS = 25000;

const SCHEDULE_PREFIX = 'schedule:';
const CURRENT_SCHEDULE_KEY = 'current_schedule';
const PROFILES_KEY = 'profiles';
const PLAYER_REGISTRY_KEY = 'players:registry';
const PLAYER_ALIASES_KEY = 'players:aliases';
const SCHEDULE_INDEX_KEY = 'schedules:index';
const DINNER_RESTAURANTS_KEY = 'dinner:restaurants';
// Web-geocoded during design from the venue's address (110-13100 Mitchell Rd,
// Richmond, BC V6V 1M8) -- sanity-check against SerpApi's own response the
// first time this is exercised with a real key.
const BADMINTON_VANCOUVER_COORDS = { lat: 49.2046, lng: -123.0795 };
const SERPAPI_BASE_URL = 'https://serpapi.com/search.json';

// Courtly's config (worker/wrangler.courtly.toml) sets SCHEDULE_TTL_SECONDS so
// public schedules self-expire; Trulioo's worker/wrangler.toml does not set it.
// Single source of truth for every public-vs-private branch in this file.
function isPublicMode(env) {
  return Number(env.SCHEDULE_TTL_SECONDS) > 0;
}

function normalizePlayerName(name) {
  return String(name || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

function readBooleanFlag(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(normalized);
}

function getShowCountryLabelFlag(env) {
  return readBooleanFlag(
    env?.SHOW_COUNTRY_LABELS ??
      env?.SHOW_COUNTRY_LABEL ??
      env?.COUNTRY_LABELS_ENABLED,
  );
}

function createHeaders(init = {}) {
  return new Headers(init);
}

function applyCors(response) {
  const headers = createHeaders(response.headers);
  Object.entries(CORS_HEADERS).forEach(([key, value]) => {
    headers.set(key, value);
  });
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function normalizePath(path) {
  if (!path || path === '/') return '/';
  const stripped = path.replace(/\/+$/, '');
  return stripped || '/';
}

function splitPath(path) {
  return normalizePath(path).split('/').filter(Boolean);
}

function matchPath(pattern, path) {
  if (pattern === '*' || pattern === '/*') {
    return { params: {} };
  }

  const patternParts = splitPath(pattern);
  const pathParts = splitPath(path);

  if (patternParts.length !== pathParts.length) {
    return null;
  }

  const params = {};
  for (let i = 0; i < patternParts.length; i++) {
    const expected = patternParts[i];
    const actual = pathParts[i];
    if (expected.startsWith(':')) {
      params[expected.slice(1)] = decodeURIComponent(actual);
      continue;
    }
    if (expected !== actual) {
      return null;
    }
  }

  return { params };
}

function jsonResponse(data, init = {}) {
  const headers = createHeaders(init.headers);
  if (!headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json; charset=utf-8');
  }
  return new Response(JSON.stringify(data), {
    ...init,
    headers,
  });
}

function textResponse(text, init = {}) {
  const headers = createHeaders(init.headers);
  if (!headers.has('Content-Type')) {
    headers.set('Content-Type', 'text/plain; charset=utf-8');
  }
  return new Response(text, {
    ...init,
    headers,
  });
}

function toResponse(value) {
  if (value instanceof Response) return value;
  if (value === undefined || value === null) {
    return new Response(null, { status: 204 });
  }
  if (typeof value === 'string') {
    return textResponse(value);
  }
  return jsonResponse(value);
}

function cors() {
  return async (c, next) => {
    if (c.req.method === 'OPTIONS') {
      return new Response(null, { status: 204 });
    }
    return next();
  };
}

function createRequestContext(request, env, params) {
  const url = new URL(request.url);
  return {
    req: {
      raw: request,
      method: request.method,
      url,
      header: (name) => request.headers.get(name),
      json: () => request.json(),
      text: () => request.text(),
      param: (name) => params[name],
      query: (name) => url.searchParams.get(name),
    },
    env,
    json: (data, init) => jsonResponse(data, init),
    text: (text, init) => textResponse(text, init),
  };
}

class Hono {
  constructor() {
    this.middlewares = [];
    this.routes = [];
  }

  use(path, handler) {
    if (typeof path === 'function') {
      handler = path;
      path = '*';
    }
    this.middlewares.push({ path, handler });
    return this;
  }

  get(path, handler) {
    this.routes.push({ method: 'GET', path, handler });
    return this;
  }

  post(path, handler) {
    this.routes.push({ method: 'POST', path, handler });
    return this;
  }

  async fetch(request, env = {}, ctx = {}) {
    const url = new URL(request.url);
    const path = normalizePath(url.pathname);

    const routeEntry = this.routes.find((route) => {
      if (route.method !== request.method) return false;
      return matchPath(route.path, path) !== null;
    });

    const match = routeEntry ? matchPath(routeEntry.path, path) : null;
    const c = createRequestContext(request, env, match ? match.params : {});

    const run = async (index) => {
      while (index < this.middlewares.length) {
        const middleware = this.middlewares[index];
        index += 1;
        if (!matchPath(middleware.path, path)) continue;
        return middleware.handler(c, () => run(index));
      }
      if (!routeEntry) {
        return jsonResponse({ error: 'Not found' }, { status: 404 });
      }
      return routeEntry.handler(c, ctx);
    };

    try {
      return applyCors(toResponse(await run(0)));
    } catch (error) {
      return applyCors(
        jsonResponse(
          { error: error instanceof Error ? error.message : String(error) },
          { status: 500 },
        ),
      );
    }
  }
}

function generateScheduleCode() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let code = 'BADM-';
  for (let i = 0; i < 4; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

function buildShareUrl(baseUrl, scheduleCode) {
  const root = (baseUrl || '').trim().replace(/\/$/, '');
  if (!root) return scheduleCode;
  return `${root}/?scheduleCode=${encodeURIComponent(scheduleCode)}`;
}

function getLayout(n, nc) {
  if (n < nc * 2) return null;
  for (let s = 0; s <= 3; s++) {
    const a = n - s;
    if (a < nc * 2) break;
    const r = a % 4;
    if (r === 0) {
      const d = a / 4;
      if (d === nc) return { doubles: nc, singles: 0, subs: s };
      if (d > nc) return { doubles: nc, singles: 0, subs: s + (d - nc) * 4 };
    }
    if (r === 2) {
      const d = Math.floor(a / 4);
      if (d + 1 <= nc) return { doubles: d, singles: 1, subs: s };
    }
  }
  if (n >= nc * 4) return { doubles: nc, singles: 0, subs: n - nc * 4 };
  for (let s = 0; s <= n - nc * 2; s++) {
    const a = n - s;
    const r = a % 4;
    if (r === 0 || r === 2) {
      return { doubles: Math.floor(a / 4), singles: r === 2 ? 1 : 0, subs: s };
    }
  }
  return { doubles: 0, singles: nc, subs: n - nc * 2 };
}

function shuffle(arr) {
  const result = [...arr];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function teamKey(t) {
  return [...t].sort().join('|');
}

function conflictPair(a, b, conflictGroup) {
  return conflictGroup.length >= 2 && conflictGroup.includes(a) && conflictGroup.includes(b);
}

function teamOk(t, conflictGroup) {
  for (let i = 0; i < t.length; i++) {
    for (let j = i + 1; j < t.length; j++) {
      if (conflictPair(t[i], t[j], conflictGroup)) return false;
    }
  }
  return true;
}

// Repeat costs are squared in how many times a pair has already met, so the search
// keeps spreading pairings out instead of going blind once every combination has
// been used once. Back-to-back rematches cost extra because a streak is what
// players actually notice.
const REPEAT_PARTNER_WEIGHT = 1;
const REPEAT_OPPONENT_WEIGHT = 0.6;
const CONSECUTIVE_OPPONENT_WEIGHT = 3;
const SKILL_COMPLEMENT_WEIGHT = 1;
const SKILL_TEAM_BALANCE_WEIGHT = 1;
// SKILL_SINGLES_WEIGHT currently has no observable effect: getLayout() never
// produces more than one singles court per round, so the singles pool handed
// to greedyMatch below is always exactly 2 players -- no pairing choice to
// influence. Kept for correctness in case that ever changes.
const SKILL_SINGLES_WEIGHT = 1;
function getSkill(playerSkills, name) {
  const v = playerSkills ? playerSkills[name] : undefined;
  return v === 1 || v === 2 || v === 3 ? v : 2;
}
function pairKey(a, b) {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

function createPairHistory() {
  return { partners: new Map(), opponents: new Map(), lastOpponents: new Set() };
}

function courtPairs(ct) {
  const partners = [];
  const opponents = [];
  [ct.a, ct.b].forEach((team) => {
    for (let i = 0; i < team.length; i++) {
      for (let j = i + 1; j < team.length; j++) {
        partners.push(pairKey(team[i], team[j]));
      }
    }
  });
  ct.a.forEach((p) => ct.b.forEach((q) => opponents.push(pairKey(p, q))));
  return { partners, opponents };
}

function recordRound(hist, courts) {
  const thisRound = new Set();
  (courts || []).forEach((ct) => {
    const { partners, opponents } = courtPairs(ct);
    partners.forEach((k) => hist.partners.set(k, (hist.partners.get(k) || 0) + 1));
    opponents.forEach((k) => {
      hist.opponents.set(k, (hist.opponents.get(k) || 0) + 1);
      thisRound.add(k);
    });
  });
  hist.lastOpponents = thisRound;
}

// Generic greedy minimum-cost perfect matching over an even-length list. Builds
// every candidate pair, shuffles first so equal-cost ties vary from run to run,
// then stable-sorts by cost and greedily accepts the cheapest pair whose two
// items are both still free. This is not a guaranteed-optimal assignment (a
// true optimum needs a full blossom algorithm), but for our small squared
// repeat costs it reliably beats random sampling once a group is bigger than a
// handful of players, and it runs in a single pass instead of hundreds of
// random restarts.
function greedyMatch(items, costFn) {
  const pool = shuffle(items);
  const remaining = new Set(pool);
  const candidates = [];
  for (let i = 0; i < pool.length; i++) {
    for (let j = i + 1; j < pool.length; j++) {
      candidates.push([pool[i], pool[j], costFn(pool[i], pool[j])]);
    }
  }
  candidates.sort((x, y) => x[2] - y[2]);
  const pairs = [];
  candidates.forEach(([a, b, c]) => {
    if (c === Infinity) return;
    if (remaining.has(a) && remaining.has(b)) {
      pairs.push([a, b]);
      remaining.delete(a);
      remaining.delete(b);
    }
  });
  // Anything left over means every remaining option was forbidden -- pair them
  // off by lowest cost anyway, since a schedule must still be produced. This is
  // the only path that can leave a conflict-group pair together.
  const leftover = [...remaining];
  while (leftover.length >= 2) {
    const a = leftover.shift();
    let bestIdx = 0;
    let bestCost = Infinity;
    for (let i = 0; i < leftover.length; i++) {
      const c = costFn(a, leftover[i]);
      if (c < bestCost) {
        bestCost = c;
        bestIdx = i;
      }
    }
    pairs.push([a, leftover[bestIdx]]);
    leftover.splice(bestIdx, 1);
  }
  return pairs;
}

// The single global conflict group behaves like one "no two of these may be
// teammates" clique. Matching its members first, while non-clique partners are
// still plentiful, is what actually guarantees zero conflict violations
// whenever a valid pairing exists -- a plain greedy pass over everyone can
// paint itself into a corner and force an avoidable violation just from bad
// luck in candidate order.
function matchPartnersRespectingConflicts(activePl, hist, conflictGroup, playerSkills) {
  const partnerCost = (a, b) => {
    const n = hist.partners.get(pairKey(a, b)) || 0;
    return n * n * REPEAT_PARTNER_WEIGHT - SKILL_COMPLEMENT_WEIGHT * Math.pow(getSkill(playerSkills, a) - getSkill(playerSkills, b), 2);
  };
  const cliqueActive = activePl.filter((p) => conflictGroup.includes(p));
  if (cliqueActive.length < 2) return greedyMatch(activePl, partnerCost);
  const cliqueSet = new Set(cliqueActive);
  const nonClique = shuffle(activePl.filter((p) => !cliqueSet.has(p)));
  const clique = shuffle(cliqueActive);
  const pairs = [];
  const usedNonClique = new Set();
  clique.forEach((p) => {
    const available = nonClique.filter((q) => !usedNonClique.has(q));
    if (!available.length) return;
    let bestQ = available[0];
    let bestCost = partnerCost(p, available[0]);
    for (let i = 1; i < available.length; i++) {
      const c = partnerCost(p, available[i]);
      if (c < bestCost) {
        bestCost = c;
        bestQ = available[i];
      }
    }
    usedNonClique.add(bestQ);
    pairs.push([p, bestQ]);
  });
  const matchedClique = new Set(pairs.map((pr) => pr[0]));
  const leftoverClique = clique.filter((p) => !matchedClique.has(p));
  const leftoverNonClique = nonClique.filter((q) => !usedNonClique.has(q));
  pairs.push(...greedyMatch([...leftoverClique, ...leftoverNonClique], partnerCost));
  return pairs;
}

// Builds one round's courts: splits the active pool into the singles slots and
// the doubles pool, pairs up doubles partners with conflicts respected (above),
// then matches those partner-pairs against each other -- and matches singles
// opponents directly -- to minimize repeated opponents, with an extra penalty
// for an immediate rematch.
function buildRoundCourts(activePl, layout, hist, conflictGroup, playerSkills) {
  const shuffled = shuffle(activePl);
  const singlesCount = layout.singles * 2;
  const singlesPl = shuffled.slice(0, singlesCount);
  const doublesPl = shuffled.slice(singlesCount);
  const opponentCost = (a, b) => {
    const k = pairKey(a, b);
    const n = hist.opponents.get(k) || 0;
    let c = n * n * REPEAT_OPPONENT_WEIGHT;
    if (hist.lastOpponents.has(k)) c += CONSECUTIVE_OPPONENT_WEIGHT;
    return c;
  };
  const singlesOpponentCost = (a, b) => opponentCost(a, b) + SKILL_SINGLES_WEIGHT * Math.pow(getSkill(playerSkills, a) - getSkill(playerSkills, b), 2);
  const partnerPairs = matchPartnersRespectingConflicts(doublesPl, hist, conflictGroup, playerSkills);
  const courtPairCost = (pairA, pairB) => {
    let c = 0;
    pairA.forEach((p) => pairB.forEach((q) => { c += opponentCost(p, q); }));
    const skillSum = (pair) => pair.reduce((s, p) => s + getSkill(playerSkills, p), 0);
    c += SKILL_TEAM_BALANCE_WEIGHT * Math.pow(skillSum(pairA) - skillSum(pairB), 2);
    return c;
  };
  const doublesCourts = greedyMatch(partnerPairs, courtPairCost).map(([a, b]) => ({ a, b, singles: false }));
  const singlesCourts = greedyMatch(singlesPl, singlesOpponentCost).map(([a, b]) => ({ a: [a], b: [b], singles: true }));
  return [...doublesCourts, ...singlesCourts];
}

function generateRounds(rawPlayers, layout, conflictGroup, count, sitC = null, history = null, playerSkills = null) {
  if (sitC === null) {
    sitC = {};
    rawPlayers.forEach((p) => (sitC[p] = 0));
  }
  if (history === null) {
    history = createPairHistory();
  }
  const rounds = [];
  for (let r = 0; r < count; r++) {
    const sorted = shuffle(rawPlayers).sort((a, b) => sitC[a] - sitC[b]);
    const subs = sorted.slice(0, layout.subs);
    subs.forEach((p) => sitC[p]++);
    const activePl = rawPlayers.filter((p) => !subs.includes(p));
    const courts = buildRoundCourts(activePl, layout, history, conflictGroup, playerSkills);
    recordRound(history, courts);
    rounds.push({ subs, courts });
  }
  return rounds;
}

function healthPayload() {
  return {
    ok: true,
    service: 'badminton-scheduler-api',
    timestamp: new Date().toISOString(),
  };
}

function getScheduleRevision(schedule) {
  const revision = Number(schedule?.revision);
  return Number.isFinite(revision) && revision >= 0 ? revision : 0;
}

function touchSchedule(schedule) {
  const now = new Date().toISOString();
  schedule.revision = getScheduleRevision(schedule) + 1;
  schedule.updatedAt = now;
  if (!schedule.generatedAt) {
    schedule.generatedAt = now;
  }
  return schedule;
}

function formatSseMessage({ event, data, id }) {
  const lines = [];
  if (id !== undefined && id !== null) {
    lines.push(`id: ${id}`);
  }
  if (event) {
    lines.push(`event: ${event}`);
  }
  if (data !== undefined) {
    const payload = typeof data === 'string' ? data : JSON.stringify(data);
    payload.split(/\r?\n/).forEach((line) => lines.push(`data: ${line}`));
  }
  return `${lines.join('\n')}\n\n`;
}

function createSseHeaders() {
  return {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  };
}

function scheduleStreamPayload(schedule) {
  return {
    code: schedule.code,
    revision: getScheduleRevision(schedule),
    updatedAt: schedule.updatedAt || schedule.generatedAt || null,
  };
}

function getScheduleRoomStub(env, code) {
  if (!env?.SCHEDULE_ROOMS) {
    return null;
  }
  const id = env.SCHEDULE_ROOMS.idFromName(code);
  return env.SCHEDULE_ROOMS.get(id);
}

async function notifyScheduleRoom(env, code, event, data) {
  const room = getScheduleRoomStub(env, code);
  if (!room) {
    return false;
  }

  try {
    await room.fetch(
      new Request('https://schedule-room.local/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event, data }),
      }),
    );
    return true;
  } catch {
    return false;
  }
}

function toBase64(text) {
  if (typeof btoa === 'function') return btoa(text);
  if (typeof Buffer !== 'undefined') return Buffer.from(text, 'utf8').toString('base64');
  throw new Error('No base64 encoder available');
}

async function getJson(binding, key, fallback = null) {
  if (!binding?.get) return fallback;
  try {
    const value = await binding.get(key, { type: 'json' });
    return value === undefined || value === null ? fallback : value;
  } catch {
    const raw = await binding.get(key);
    if (raw === undefined || raw === null) return fallback;
    try {
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  }
}

async function putJson(binding, key, value, options) {
  if (!binding?.put) {
    throw new Error('SCHEDULES KV binding is missing');
  }
  await binding.put(key, JSON.stringify(value), options);
}

function scheduleKey(code) {
  return `${SCHEDULE_PREFIX}${code}`;
}

// The sport lives in the browser's localStorage and was never written to the
// schedule, so nothing server-side -- link previews, the watch view -- could
// name it. Whitelisted rather than free text because it is rendered into a page
// and a link-preview card. Trulioo is badminton-only; schedules generated
// before this field exists have no sport and fall back to a neutral word.
const SPORTS = ['badminton', 'pickleball', 'tennis', 'padel', 'tabletennis'];
const SPORT_LABELS = {
  badminton: 'Badminton',
  pickleball: 'Pickleball',
  tennis: 'Tennis',
  padel: 'Padel',
  tabletennis: 'Table tennis',
};
function normalizeSport(value) {
  const v = String(value || '').trim().toLowerCase();
  return SPORTS.includes(v) ? v : '';
}
function sportLabel(value) {
  return SPORT_LABELS[normalizeSport(value)] || 'Rotation';
}

async function saveSchedule(env, schedule) {
  // Courtly sets SCHEDULE_TTL_SECONDS so public schedules self-expire after a
  // week. Trulioo does not set it, so its schedules are kept indefinitely.
  const ttl = Number(env.SCHEDULE_TTL_SECONDS) || 0;
  const options = ttl > 0 ? { expirationTtl: ttl } : undefined;
  await putJson(env.SCHEDULES, scheduleKey(schedule.code), schedule, options);
}

async function loadSchedule(env, code) {
  return getJson(env.SCHEDULES, scheduleKey(code), null);
}

async function saveCurrentSchedule(env, schedule) {
  // A single namespace-wide "current" pointer cannot be shared safely between
  // unrelated public groups -- whichever group last wrote it would leak into
  // every other group's ?scheduleCode=current link. Courtly users share
  // explicit ?scheduleCode=BADM-XXXX links instead, so skip this key entirely
  // in public mode. Trulioo sets no TTL, so it keeps writing this key as before.
  if (isPublicMode(env)) return;
  await putJson(env.SCHEDULES, CURRENT_SCHEDULE_KEY, schedule);
}

async function loadCurrentSchedule(env) {
  return getJson(env.SCHEDULES, CURRENT_SCHEDULE_KEY, null);
}

async function saveProfiles(env, profiles) {
  await putJson(env.SCHEDULES, PROFILES_KEY, profiles);
}

async function loadProfiles(env) {
  return getJson(env.SCHEDULES, PROFILES_KEY, { players: [] });
}

// Canonical join-key so "Ryan", " ryan ", "RYAN" all resolve to one identity
// across weeks, regardless of casing/whitespace differences between imports.
function normalizePlayerKey(name) {
  return (name || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

async function loadPlayerRegistry(env) {
  return getJson(env.SCHEDULES, PLAYER_REGISTRY_KEY, {});
}

async function savePlayerRegistry(env, registry) {
  await putJson(env.SCHEDULES, PLAYER_REGISTRY_KEY, registry);
}

// Records/updates canonical display names so later aggregation (leaderboard)
// can match the same person across schedules even if casing/spacing drifts.
// The first-seen spelling of a name wins as the canonical display form.
async function registerPlayers(env, names, dateStr) {
  const registry = await loadPlayerRegistry(env);
  let changed = false;

  (names || []).forEach((name) => {
    const key = normalizePlayerKey(name);
    if (!key) return;
    if (!registry[key]) {
      registry[key] = { name, firstSeen: dateStr, lastSeen: dateStr };
      changed = true;
    } else if (registry[key].lastSeen !== dateStr) {
      registry[key].lastSeen = dateStr;
      changed = true;
    }
  });

  if (changed) await savePlayerRegistry(env, registry);
  return registry;
}

// Manual overrides for name variants normalizePlayerKey() cannot merge on its
// own (different name forms for the same person, e.g. "Ryan" vs "Ryan Xu",
// rather than just casing/whitespace drift). Maps a normalized key straight to
// the display name to use, so both variants converge on one leaderboard row
// regardless of which spelling a given week's import used.
async function loadPlayerAliases(env) {
  return getJson(env.SCHEDULES, PLAYER_ALIASES_KEY, {});
}

function canonicalPlayerName(registry, name, aliases = {}) {
  const key = normalizePlayerKey(name);
  if (aliases[key]) return aliases[key];
  return registry?.[key]?.name || name;
}

async function loadScheduleIndex(env) {
  return getJson(env.SCHEDULES, SCHEDULE_INDEX_KEY, []);
}

// Appends a lightweight pointer to every generated schedule so the
// leaderboard can walk history without scanning the whole KV namespace.
async function addToScheduleIndex(env, entry) {
  const index = await loadScheduleIndex(env);
  const deduped = index.filter((e) => e.code !== entry.code);
  deduped.push(entry);
  deduped.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  await putJson(env.SCHEDULES, SCHEDULE_INDEX_KEY, deduped);
}

async function loadDinnerRestaurants(env) {
  return getJson(env.SCHEDULES, DINNER_RESTAURANTS_KEY, []);
}
async function saveDinnerRestaurants(env, list) {
  await putJson(env.SCHEDULES, DINNER_RESTAURANTS_KEY, list);
}

// NOTE: the exact SerpApi request/response shape below is a best-effort
// starting point from documentation, not verified against a live key --
// per the design doc, this needs a real SERPAPI_KEY to confirm/fix.
async function serpApiMapsSearch(env, query) {
  const url = `${SERPAPI_BASE_URL}?engine=google_maps&type=search&q=${encodeURIComponent(query)}&ll=@${BADMINTON_VANCOUVER_COORDS.lat},${BADMINTON_VANCOUVER_COORDS.lng},14z&api_key=${env.SERPAPI_KEY}`;
  const res = await fetch(url);
  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    throw new Error(`SerpApi Maps search failed: HTTP ${res.status} ${bodyText.slice(0, 300)}`);
  }
  return res.json();
}

async function serpApiDirections(env, destLat, destLng) {
  const origin = `${BADMINTON_VANCOUVER_COORDS.lat},${BADMINTON_VANCOUVER_COORDS.lng}`;
  const destination = `${destLat},${destLng}`;
  const url = `${SERPAPI_BASE_URL}?engine=google_maps_directions&start_addr=${encodeURIComponent(origin)}&end_addr=${encodeURIComponent(destination)}&travel_mode=0&api_key=${env.SERPAPI_KEY}`;
  const res = await fetch(url);
  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    throw new Error(`SerpApi Directions failed: HTTP ${res.status} ${bodyText.slice(0, 300)}`);
  }
  return res.json();
}

// A direct name query can resolve to a single `place_results` object or a
// `local_results` list, depending on how unambiguous the name is.
function parseMapsSearchResult(json) {
  const place = json?.place_results || (Array.isArray(json?.local_results) ? json.local_results[0] : null);
  if (!place) return null;
  const coords = place.gps_coordinates || {};
  if (!place.data_id || !place.title || coords.latitude == null || coords.longitude == null) return null;
  const cuisine = Array.isArray(place.type) ? place.type[0] : (place.type || (Array.isArray(place.types) ? place.types[0] : ''));
  return {
    id: place.data_id,
    name: place.title,
    address: place.address || '',
    cuisine: cuisine || '',
    lat: coords.latitude,
    lng: coords.longitude,
    rating: typeof place.rating === 'number' ? place.rating : null,
    reviews: typeof place.reviews === 'number' ? place.reviews : null,
  };
}

function parseDirectionsResult(json) {
  const route = Array.isArray(json?.directions) ? json.directions[0] : (Array.isArray(json?.routes) ? json.routes[0] : null);
  if (!route) return null;
  const distanceMeters = typeof route.distance === 'number' ? route.distance : (typeof route.distance?.value === 'number' ? route.distance.value : null);
  const durationSeconds = typeof route.duration === 'number' ? route.duration : (typeof route.duration?.value === 'number' ? route.duration.value : null);
  if (distanceMeters == null || durationSeconds == null) return null;
  return { distanceMeters, driveMinutes: Math.round(durationSeconds / 60) };
}

async function handleAddDinnerRestaurant(c) {
  if (isPublicMode(c.env)) return c.json({ error: 'Not available' }, 404);
  const body = await c.req.json();
  const { name, alreadyBeenHere } = body ?? {};
  if (!name || typeof name !== 'string') return c.json({ error: 'Missing name' }, 400);

  const searchResult = await serpApiMapsSearch(c.env, name);
  const place = parseMapsSearchResult(searchResult);
  if (!place) return c.json({ error: 'Could not find that restaurant' }, 400);

  const dirResult = await serpApiDirections(c.env, place.lat, place.lng);
  const direction = parseDirectionsResult(dirResult);
  if (!direction) return c.json({ error: 'Could not determine drive time' }, 400);
  const { distanceMeters, driveMinutes } = direction;
  if (driveMinutes > 20) return c.json({ error: 'Too far — over a 20-minute drive' }, 400);

  const list = await loadDinnerRestaurants(c.env);
  const existingIdx = list.findIndex((r) => r.id === place.id);
  const entry = {
    id: place.id,
    name: place.name,
    address: place.address,
    cuisine: place.cuisine,
    distanceMeters,
    driveMinutes,
    rating: place.rating,
    reviews: place.reviews,
    visited: !!alreadyBeenHere,
  };
  if (existingIdx >= 0) {
    list[existingIdx] = {
      ...list[existingIdx],
      rating: place.rating,
      reviews: place.reviews,
      visited: list[existingIdx].visited || !!alreadyBeenHere,
    };
  } else {
    list.push(entry);
  }
  await saveDinnerRestaurants(c.env, list);
  return c.json({ restaurant: existingIdx >= 0 ? list[existingIdx] : entry });
}

async function handleListDinnerRestaurants(c) {
  if (isPublicMode(c.env)) return c.json({ error: 'Not available' }, 404);
  const list = await loadDinnerRestaurants(c.env);
  const wantVisited = c.req.query('visited') === '1';
  return c.json({ restaurants: list.filter((r) => !!r.visited === wantVisited) });
}

async function handleCheckOffDinnerRestaurant(c) {
  if (isPublicMode(c.env)) return c.json({ error: 'Not available' }, 404);
  const id = c.req.param('id');
  const list = await loadDinnerRestaurants(c.env);
  const idx = list.findIndex((r) => r.id === id);
  if (idx < 0) return c.json({ error: 'Restaurant not found' }, 404);
  list[idx] = { ...list[idx], visited: true };
  await saveDinnerRestaurants(c.env, list);
  return c.json({ restaurant: list[idx] });
}

async function handleUnvisitDinnerRestaurant(c) {
  if (isPublicMode(c.env)) return c.json({ error: 'Not available' }, 404);
  const id = c.req.param('id');
  const list = await loadDinnerRestaurants(c.env);
  const idx = list.findIndex((r) => r.id === id);
  if (idx < 0) return c.json({ error: 'Restaurant not found' }, 404);
  list[idx] = { ...list[idx], visited: false };
  await saveDinnerRestaurants(c.env, list);
  return c.json({ restaurant: list[idx] });
}

async function createQrDataUrl(text) {
  const svg = await QRCode.toString(text, { type: 'svg' });
  return `data:image/svg+xml;base64,${toBase64(svg)}`;
}

async function handleGenerateSchedule(c) {
  const body = await c.req.json();
  const {
    numCourts,
    players,
    conflictGroup,
    layout,
    rounds,
    shareBaseUrl,
    isDemo,
    sport,
    scheduleCode: requestedCode,
  } = body ?? {};

  if (!numCourts || !players || !Array.isArray(players)) {
    return c.json({ error: 'Invalid input' }, { status: 400 });
  }

  const playerNames = players
    .map((p) => (typeof p === 'string' ? p : p.name))
    .filter(Boolean);
  const computedLayout = layout || getLayout(playerNames.length, numCourts);

  if (!computedLayout) {
    return c.json({ error: 'Cannot create valid layout' }, { status: 400 });
  }

  // Reusing the code keeps one session to one record. Minting a new code on
  // every edit is what produced 46 schedules for a single Wednesday, and it
  // also silently stales any link already shared with the group.
  const validCode = typeof requestedCode === 'string' && /^BADM-[A-Z0-9]{4}$/.test(requestedCode);
  const candidate = validCode ? await loadSchedule(c.env, requestedCode) : null;
  // A demo-flag flip must not reuse: the code may already sit in schedules:index
  // from a real session, and the leaderboard never re-checks isDemo.
  const existing = candidate && !!candidate.isDemo === !!isDemo ? candidate : null;
  const scheduleCode = existing ? existing.code : generateScheduleCode();
  // Skill ratings are Trulioo-only: a public-mode request is never allowed to
  // influence scheduling with skill data, even if it attaches players[].skill
  // directly, rather than relying on the UI simply never sending it.
  const incomingSkills = {};
  players.forEach((p) => {
    if (p && typeof p === 'object' && p.name && (p.skill === 1 || p.skill === 2 || p.skill === 3)) {
      incomingSkills[p.name] = p.skill;
    }
  });
  const playerSkills = isPublicMode(c.env)
    ? null
    : (Object.keys(incomingSkills).length ? incomingSkills : existing?.playerSkills || null);
  const roundData = Array.isArray(rounds)
    ? rounds
    : generateRounds(playerNames, computedLayout, conflictGroup || [], 15, null, null, playerSkills);
  const shareUrl = buildShareUrl(shareBaseUrl || c.req.header('origin'), scheduleCode);
  const qrDataUrl = await createQrDataUrl(shareUrl);

  const schedule = {
    code: scheduleCode,
    generatedAt: existing?.generatedAt || new Date().toISOString(),
    rounds: roundData,
    players: playerNames,
    numCourts,
    conflictGroup: Array.isArray(conflictGroup) ? conflictGroup : [],
    layout: computedLayout,
    shareUrl,
    isDemo: !!isDemo,
    // Fall back to what the reused schedule already had: an edit that omits the
    // field must not silently erase the sport off an existing session.
    sport: normalizeSport(sport) || normalizeSport(existing?.sport),
    playerSkills,
  };

  if (existing) {
    schedule.revision = getScheduleRevision(existing);
    if (existing.sharedAt) {
      schedule.sharedAt = existing.sharedAt;
      schedule.sharedBy = existing.sharedBy;
    }
  }

  touchSchedule(schedule);

  await saveSchedule(c.env, schedule);
  // Every freshly generated schedule becomes the "current" one immediately, so
  // the durable ?scheduleCode=current link always reflects the latest rotation
  // without requiring a separate explicit "share" click each week.
  await saveCurrentSchedule(c.env, schedule);
  if (existing) {
    // Only a reused code has a Durable Object room with viewers in it.
    await notifyScheduleRoom(c.env, scheduleCode, 'schedule-updated', scheduleStreamPayload(schedule));
  }
  return c.json({
    scheduleCode,
    shareUrl,
    qrDataUrl,
    schedule,
  });
}

async function handleShareSchedule(c) {
  const body = await c.req.json();
  const { scheduleCode, organizer, group } = body ?? {};

  if (!scheduleCode || !organizer) {
    return c.json({ error: 'Missing scheduleCode or organizer' }, { status: 400 });
  }

  const schedule = await loadSchedule(c.env, scheduleCode);
  if (!schedule) {
    return c.json({ error: 'Schedule not found' }, { status: 404 });
  }

  const sharedAt = new Date().toISOString();
  schedule.sharedAt = sharedAt;
  schedule.sharedBy = organizer;
  touchSchedule(schedule);

  await saveSchedule(c.env, schedule);
  await saveCurrentSchedule(c.env, schedule);
  // A real session is always shared with the group; a smoke test never is.
  // Indexing here — rather than on every generate — is what keeps one session
  // to one leaderboard record. Because the code is now reused across edits
  // (see handleGenerateSchedule), this entry keeps pointing at the final roster.
  if (!schedule.isDemo) {
    const sessionDate = pacificDateStr(new Date(schedule.generatedAt));
    // The player registry is namespace-global with no TTL (see handleProfiles);
    // writing to it in public mode would leak one group's names into every
    // other group's leaderboard, permanently. Skip it in public mode --
    // leaderboard stats still work from the schedules themselves, falling
    // back to the raw name via canonicalPlayerName when the registry has none.
    if (!isPublicMode(c.env)) {
      await registerPlayers(c.env, schedule.players || [], sessionDate);
    }
    // addToScheduleIndex dedupes by replacing, so a re-share would otherwise
    // overwrite an entry's original provenance. Preserve whatever source it had.
    const priorIndex = await loadScheduleIndex(c.env);
    const priorSource = priorIndex.find((e) => e.code === schedule.code)?.source;
    const indexEntry = {
      code: schedule.code,
      date: sessionDate,
      playerCount: (schedule.players || []).length,
      source: priorSource || 'manual',
    };
    // Only public (Courtly) clients send a group. Omitting the key entirely
    // keeps Trulioo's entries exactly as they were.
    if (typeof group === 'string' && group) indexEntry.group = group;
    await addToScheduleIndex(c.env, indexEntry);
  }
  await notifyScheduleRoom(c.env, scheduleCode, 'schedule-shared', scheduleStreamPayload(schedule));

  return c.json({ ok: true, sharedAt, sharedBy: organizer, schedule });
}

async function handleGetSchedule(c) {
  const code = c.req.param('code');
  // "current" is a stable pseudo-code (not a real schedule code) that always
  // resolves to whichever schedule is presently active — used for a durable
  // share link (?scheduleCode=current) that auto-updates week to week. In
  // public mode saveCurrentSchedule never writes this key (see above), so
  // resolving it would only ever return stale or cross-group data; 404 instead.
  if (code === 'current' && isPublicMode(c.env)) {
    return c.json({ error: 'Not found' }, { status: 404 });
  }
  const schedule = code === 'current' ? await loadCurrentSchedule(c.env) : await loadSchedule(c.env, code);

  if (!schedule) {
    return c.json({ error: 'Schedule not found' }, { status: 404 });
  }

  return c.json({ schedule });
}

const OG_FALLBACK_IMAGE_URL = 'https://trulioo-badminton.onrender.com/og-trulioo.png';

async function handleScheduleOgImage(c) {
  const code = c.req.param('code');
  try {
    const schedule = code === 'current' ? await loadCurrentSchedule(c.env) : await loadSchedule(c.env, code);
    const cardData = schedule ? buildOgCardData(schedule) : null;
    if (!cardData) {
      return Response.redirect(OG_FALLBACK_IMAGE_URL, 302);
    }
    // ImageResponse renders lazily inside a ReadableStream's start() callback,
    // which runs after the Response it returns is already constructed -- a
    // render failure there (e.g. a future <div> missing display:flex, see the
    // comment on renderCourtBlock above) would throw outside this try/catch
    // and ship as a truncated 200 instead of falling back below. Buffering the
    // body here forces that render to finish (and to throw, if it's going to)
    // while still inside the try.
    const image = new ImageResponse(renderOgCardHtml(cardData), { width: 1200, height: 630 });
    const bytes = await image.arrayBuffer();
    return new Response(bytes, {
      headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=300' },
    });
  } catch (_err) {
    return Response.redirect(OG_FALLBACK_IMAGE_URL, 302);
  }
}

async function handleScheduleStream(c) {
  const code = c.req.param('code');
  if (code === 'current') {
    // "current" has no single Durable Object room (the underlying schedule
    // code changes week to week); clients polling /api/schedule/current
    // handle picking up changes instead of subscribing to a live stream.
    return c.json({ error: 'Live stream is not available for the current pseudo-code' }, { status: 400 });
  }
  const schedule = await loadSchedule(c.env, code);

  if (!schedule) {
    return c.json({ error: 'Schedule not found' }, { status: 404 });
  }

  const room = getScheduleRoomStub(c.env, code);
  if (!room) {
    return c.json({ error: 'Schedule room binding is missing' }, { status: 503 });
  }

  return room.fetch(c.req.raw);
}

async function handleExtendSchedule(c) {
  const code = c.req.param('code');
  const body = await c.req.json();
  const { count = 5, baseRoundCount } = body ?? {};

  const schedule = await loadSchedule(c.env, code);
  if (!schedule) {
    return c.json({ error: 'Schedule not found' }, { status: 404 });
  }

  const existingRounds = Array.isArray(schedule.rounds) ? schedule.rounds : [];
  const currentRoundCount = existingRounds.length;
  const requestedBaseRoundCount = Number(baseRoundCount);
  if (!Number.isInteger(requestedBaseRoundCount) || requestedBaseRoundCount !== currentRoundCount) {
    return c.json({ schedule, extended: false });
  }

  const sitC = Object.fromEntries((schedule.players || []).map((p) => [p, 0]));
  const history = createPairHistory();
  existingRounds.forEach((rnd) => {
    (rnd.subs || []).forEach((p) => {
      if (p in sitC) sitC[p]++;
    });
    recordRound(history, rnd.courts);
  });

  const newRounds = generateRounds(
    schedule.players || [],
    schedule.layout,
    schedule.conflictGroup || [],
    count,
    sitC,
    history,
    schedule.playerSkills || null,
  );

  schedule.rounds = [...existingRounds, ...newRounds];
  touchSchedule(schedule);
  await saveSchedule(c.env, schedule);

  const currentSchedule = await loadCurrentSchedule(c.env);
  if (currentSchedule?.code === schedule.code) {
    await saveCurrentSchedule(c.env, schedule);
  }

  await notifyScheduleRoom(c.env, code, 'schedule-updated', scheduleStreamPayload(schedule));

  return c.json({ schedule, extended: true });
}

async function handleProfiles(c) {
  const body = await c.req.json();
  const { players } = body ?? {};

  if (!Array.isArray(players)) {
    return c.json({ error: 'Players must be an array' }, { status: 400 });
  }

  // Profiles are a namespace-global key with no TTL; writing them in public
  // mode would leak one group's roster to every other group, permanently.
  // The SPA calls this opportunistically, so no-op rather than error.
  if (isPublicMode(c.env)) {
    return c.json({ ok: true, skipped: true });
  }

  const profiles = {
    players,
  };

  await saveProfiles(c.env, profiles);
  return c.json({ ok: true });
}

// When several registry keys alias to the same canonical name (e.g. "ryan"
// and "ryan xu"), firstSeen/lastSeen must span all of them, not just whichever
// key happens to match the canonical name's own normalized form.
function computeCanonicalSeenDates(registry, aliases) {
  const result = {};
  Object.entries(registry).forEach(([key, info]) => {
    const canonName = aliases[key] || info.name;
    const cur = result[canonName];
    if (!cur) {
      result[canonName] = { firstSeen: info.firstSeen, lastSeen: info.lastSeen };
    } else {
      if (info.firstSeen && (!cur.firstSeen || info.firstSeen < cur.firstSeen)) cur.firstSeen = info.firstSeen;
      if (info.lastSeen && (!cur.lastSeen || info.lastSeen > cur.lastSeen)) cur.lastSeen = info.lastSeen;
    }
  });
  return result;
}

// Pure so it can be unit-tested without KV. `canon` maps a raw roster name to
// its canonical spelling; the caller owns the registry and alias lookups.
function aggregateSessions(sessions, canon) {
  const stats = {};
  const ensure = (name) => {
    if (!stats[name]) {
      stats[name] = { name, games: 0, sits: 0, sessions: 0, partners: {}, opponents: {}, dates: [] };
    }
    return stats[name];
  };

  for (const { date, schedule } of sessions) {
    if (!schedule || !Array.isArray(schedule.rounds)) continue;
    const seenThisSession = new Set();

    schedule.rounds.forEach((rnd) => {
      (rnd.subs || []).forEach((p) => {
        const name = canon(p);
        ensure(name).sits += 1;
        seenThisSession.add(name);
      });
      (rnd.courts || []).forEach((ct) => {
        [ct.a, ct.b].forEach((team, idx) => {
          const otherTeam = idx === 0 ? ct.b : ct.a;
          (team || []).forEach((p) => {
            const name = canon(p);
            const entry = ensure(name);
            entry.games += 1;
            seenThisSession.add(name);
            team.filter((q) => q !== p).forEach((q) => {
              const k = canon(q);
              entry.partners[k] = (entry.partners[k] || 0) + 1;
            });
            (otherTeam || []).forEach((q) => {
              const k = canon(q);
              entry.opponents[k] = (entry.opponents[k] || 0) + 1;
            });
          });
        });
      });
    });

    seenThisSession.forEach((name) => {
      const entry = ensure(name);
      entry.sessions += 1;
      if (date) entry.dates.push(date);
    });
  }

  return stats;
}

async function handleLeaderboard(c) {
  const registry = await loadPlayerRegistry(c.env);
  const aliases = await loadPlayerAliases(c.env);
  const seenDates = computeCanonicalSeenDates(registry, aliases);
  const index = filterIndexByGroup(
    filterIndexByAge(await loadScheduleIndex(c.env), c.env.SCHEDULE_TTL_SECONDS, Date.now()),
    c.req.query('group'),
  );

  const canon = (name) => canonicalPlayerName(registry, name, aliases);
  const sessions = [];
  for (const entry of index) {
    const schedule = await loadSchedule(c.env, entry.code);
    if (schedule) sessions.push({ date: entry.date, schedule });
  }
  const stats = aggregateSessions(sessions, canon);

  const leaderboard = Object.values(stats)
    .map((s) => ({
      name: s.name,
      sessions: s.sessions,
      games: s.games,
      sits: s.sits,
      uniquePartners: Object.keys(s.partners).length,
      uniqueOpponents: Object.keys(s.opponents).length,
      firstSeen: seenDates[s.name]?.firstSeen || null,
      lastSeen: seenDates[s.name]?.lastSeen || null,
    }))
    .sort((a, b) => b.games - a.games || b.sessions - a.sessions);

  return c.json({ leaderboard, sessionCount: index.length });
}

// Scopes the schedule index to one group. A falsy group means "ungrouped only",
// which is what keeps the single-tenant Trulioo deployment behaving exactly as
// before: its entries carry no group field and its client sends no group param.
function filterIndexByGroup(index, group) {
  if (!group) return index.filter((e) => !e.group);
  return index.filter((e) => e.group === group);
}

// Index entries outlive the schedules they point at once SCHEDULE_TTL_SECONDS
// is set, so drop entries older than that window at read time. Trulioo sets no
// TTL, so nothing is ever dropped there.
function filterIndexByAge(index, ttlSeconds, now) {
  const ttl = Number(ttlSeconds) || 0;
  if (ttl <= 0) return index;
  const cutoffMs = now - ttl * 1000;
  return index.filter((e) => {
    const t = Date.parse(`${e.date}T23:59:59Z`);
    return Number.isNaN(t) ? true : t >= cutoffMs;
  });
}

// Reads only the index key — no schedule loads — so this stays fast regardless
// of how much history accumulates.
async function handleSessions(c) {
  const index = filterIndexByGroup(
    filterIndexByAge(await loadScheduleIndex(c.env), c.env.SCHEDULE_TTL_SECONDS, Date.now()),
    c.req.query('group'),
  );
  const sessions = [...index].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return c.json({ sessions });
}

async function handleData(c) {
  const publicMode = isPublicMode(c.env);
  // profiles.players is a namespace-global registry; never return it in
  // public mode, or one group's names would leak into every other group's.
  const profiles = publicMode ? { players: [] } : await loadProfiles(c.env);
  // The country lookup was a checked-in file of real colleagues' names and
  // nationalities. It was deleted: Render publishes the repo root verbatim, so
  // it was downloadable from the production URL. Both deployments already ran
  // with SHOW_COUNTRY_LABELS="false", so nothing rendered it. The keys stay in
  // the response so the SPA's reader needs no change.
  const countries = {};
  return c.json({
    currentSchedule: await loadCurrentSchedule(c.env),
    players: profiles.players || [],
    showCountryLabel: getShowCountryLabelFlag(c.env),
    playerCountryLookup: countries,
    countryLookup: countries,
  });
}

class ScheduleRoom {
  constructor(state) {
    this.state = state;
    this.encoder = new TextEncoder();
    this.connections = new Set();
    this.heartbeat = null;
  }

  async fetch(request) {
    if (request.method === 'GET') {
      return this.handleStream();
    }

    if (request.method === 'POST') {
      return this.handlePublish(request);
    }

    return new Response('Method Not Allowed', { status: 405 });
  }

  handleStream() {
    const connection = { controller: null };

    const cleanup = () => {
      if (!connection.controller) {
        return;
      }

      this.connections.delete(connection);
      connection.controller = null;

      if (!this.connections.size && this.heartbeat) {
        clearInterval(this.heartbeat);
        this.heartbeat = null;
      }
    };

    const stream = new ReadableStream({
      start: (controller) => {
        connection.controller = controller;
        this.connections.add(connection);

        if (!this.heartbeat) {
          this.heartbeat = setInterval(() => {
            this.broadcastRaw(': ping\n\n');
          }, SSE_PING_MS);
        }

        controller.enqueue(this.encoder.encode(': connected\n\n'));
      },
      cancel: cleanup,
    });

    return new Response(stream, { headers: createSseHeaders() });
  }

  async handlePublish(request) {
    const body = await request.json();
    const event = body?.event || 'schedule-updated';
    const data = body?.data ?? null;
    const message = formatSseMessage({
      event,
      data,
      id: data && data.revision,
    });

    this.broadcastRaw(message);
    return new Response(JSON.stringify({ ok: true }), {
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  broadcastRaw(message) {
    for (const connection of [...this.connections]) {
      try {
        connection.controller.enqueue(this.encoder.encode(message));
      } catch {
        this.removeConnection(connection);
      }
    }
  }

  removeConnection(connection) {
    this.connections.delete(connection);
    if (!this.connections.size && this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }
}

// Builds a session-day window in Pacific time, expressed with the correct
// UTC offset for that date (handles PST/PDT without manual toggling).
// Pass `dateOverride` (YYYY-MM-DD) to build the window for a specific day
// (e.g. testing an upcoming Wednesday) instead of "today".
function pacificDateStr(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

async function handlePlayer(c) {
  const requested = c.req.param('name') || '';
  if (!requested) return c.json({ error: 'Missing player name' }, { status: 400 });

  const registry = await loadPlayerRegistry(c.env);
  const aliases = await loadPlayerAliases(c.env);
  const canon = (name) => canonicalPlayerName(registry, name, aliases);
  const target = canon(requested);

  const index = filterIndexByGroup(
    filterIndexByAge(await loadScheduleIndex(c.env), c.env.SCHEDULE_TTL_SECONDS, Date.now()),
    c.req.query('group'),
  );
  const sessions = [];
  for (const entry of index) {
    const schedule = await loadSchedule(c.env, entry.code);
    if (schedule) sessions.push({ date: entry.date, schedule });
  }

  const stats = aggregateSessions(sessions, canon);
  const me = stats[target];
  if (!me) return c.json({ error: 'Player not found' }, { status: 404 });

  const rank = (counts) => Object.entries(counts)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1));

  // The point of the feature: variety is what this app optimizes for, so show
  // who it has not yet paired you with.
  const neverPartnered = Object.keys(stats)
    .filter((n) => n !== target && !me.partners[n])
    .sort();

  return c.json({
    player: {
      name: me.name,
      sessions: me.sessions,
      games: me.games,
      sits: me.sits,
      partners: rank(me.partners),
      opponents: rank(me.opponents),
      neverPartnered,
      dates: [...me.dates].sort().reverse(),
    },
  });
}

// --- Watch view --------------------------------------------------------------
// Apple Watch has no Safari; its hidden WebKit view runs scripts unreliably and
// the main SPA builds its whole UI in JS, so it cannot be used there. These
// routes render finished markup/text on the server instead: no JS, no fetch, no
// framework. Round state lives in the URL so prev/next are plain links, and
// ?fmt=txt returns the same data as text for the watch Shortcuts app, which can
// display a URL's contents without a browser at all.

const WATCH_CODE_RE = /^BADM-[A-Z0-9]{4}$/;
const WATCH_POINTER_KEY = 'watch:current';

// The watch pointer is deliberately separate from current_schedule. That key is
// rewritten by every generate, extend and round-edit (see handleGenerateSchedule),
// so a permanent watch URL built on it would follow someone's half-finished
// tinkering. This one moves only when a person presses "Share to watch".
//
// In public mode the pointer is scoped per group, because a single
// namespace-wide key would let one group's watch link show another group's
// rotation -- the same reason handleGetSchedule refuses the "current"
// pseudo-code there.
function watchPointerKey(env, group) {
  const g = String(group || '').trim();
  if (!isPublicMode(env)) return WATCH_POINTER_KEY;
  return g ? `${WATCH_POINTER_KEY}:${g}` : '';
}

async function handleSetWatchPointer(c) {
  const body = await c.req.json().catch(() => ({}));
  const scheduleCode = String(body.scheduleCode || '').toUpperCase();
  if (!WATCH_CODE_RE.test(scheduleCode)) {
    return c.json({ error: 'Missing or malformed scheduleCode' }, { status: 400 });
  }

  const key = watchPointerKey(c.env, body.group);
  if (!key) {
    // Public mode with no group: refuse rather than write a shared key.
    return c.json({ error: 'Missing group' }, { status: 400 });
  }

  const schedule = await loadSchedule(c.env, scheduleCode);
  if (!schedule) return c.json({ error: 'Schedule not found' }, { status: 404 });

  await putJson(c.env.SCHEDULES, key, { code: scheduleCode, setAt: new Date().toISOString() });
  return c.json({ ok: true, scheduleCode });
}

async function loadWatchPointerSchedule(c) {
  const key = watchPointerKey(c.env, c.req.query('g'));
  if (!key) return null;
  const pointer = await getJson(c.env.SCHEDULES, key, null);
  if (!pointer || !WATCH_CODE_RE.test(String(pointer.code || ''))) return null;
  return loadSchedule(c.env, pointer.code);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function watchNameKey(name) {
  return String(name || '').trim().toLowerCase();
}

// Where one player sits in a round: which court, who with, who against.
function findPlayerInRound(round, key) {
  const courts = Array.isArray(round && round.courts) ? round.courts : [];
  for (let i = 0; i < courts.length; i += 1) {
    const court = courts[i] || {};
    for (const [side, other] of [['a', 'b'], ['b', 'a']]) {
      const team = Array.isArray(court[side]) ? court[side] : [];
      if (team.some((n) => watchNameKey(n) === key)) {
        return {
          court: i + 1,
          partners: team.filter((n) => watchNameKey(n) !== key),
          opponents: Array.isArray(court[other]) ? court[other] : [],
        };
      }
    }
  }
  return null;
}

// One line per round for a single player -- the whole night at a glance, which
// is what a watch is actually good for. Needs no notion of "current round".
function watchPlayerRows(schedule, name) {
  const key = watchNameKey(name);
  const rounds = Array.isArray(schedule.rounds) ? schedule.rounds : [];
  return rounds.map((round, i) => {
    const spot = findPlayerInRound(round, key);
    if (!spot) return { round: i + 1, playing: false, detail: 'sitting out' };
    const partner = spot.partners.length ? `with ${spot.partners.join(' + ')}` : 'singles';
    const versus = spot.opponents.length ? ` vs ${spot.opponents.join(' + ')}` : '';
    return { round: i + 1, playing: true, court: spot.court, detail: `${partner}${versus}` };
  });
}

// `me` stars whichever court a named player is on, for the Shortcuts text
// views -- separate from `p` (which replaces the whole view with one
// player's whole night) since here we still want everyone's courts, just
// with one line marked. Shortcuts' "Show Result" has no color, so a plain
// glyph is the only way to make a line stand out.
function watchRoundRows(round, me) {
  const courts = Array.isArray(round && round.courts) ? round.courts : [];
  const key = watchNameKey(me);
  return courts.map((court, i) => {
    const a = Array.isArray(court.a) ? court.a : [];
    const b = Array.isArray(court.b) ? court.b : [];
    const mine = !!key && [...a, ...b].some((n) => watchNameKey(n) === key);
    return { court: i + 1, a: a.join(' + '), b: b.join(' + '), mine };
  });
}

// For the HTML round view only: mirrors index.html's self-chip behavior
// (renderSchedule's myCourtIdx/selfOnB/leftIdx logic) so a named viewer sees
// their own court first, their own team on the left, and their own chip
// leading that team's stack -- not just marked, but put where their eye
// already goes. The text views keep their separate star-marker treatment
// in watchRoundRows/watchRoundBlock, since a plain-text line has no
// left/right to swap.
function watchSelfCourtRows(round, me) {
  const courts = Array.isArray(round && round.courts) ? round.courts : [];
  const key = watchNameKey(me);
  const rows = courts.map((court, i) => {
    const a = Array.isArray(court.a) ? court.a : [];
    const b = Array.isArray(court.b) ? court.b : [];
    const selfOnB = !!key && b.some((n) => watchNameKey(n) === key);
    const selfOnA = !!key && a.some((n) => watchNameKey(n) === key);
    const mine = selfOnA || selfOnB;
    let left = selfOnB ? b : a;
    const right = selfOnB ? a : b;
    if (mine) {
      const si = left.findIndex((n) => watchNameKey(n) === key);
      if (si > 0) left = [left[si], ...left.slice(0, si), ...left.slice(si + 1)];
    }
    return { court: i + 1, a: left, b: right, mine };
  });
  const myIdx = rows.findIndex((r) => r.mine);
  if (myIdx > 0) rows.unshift(rows.splice(myIdx, 1)[0]);
  return rows;
}

function clampRound(raw, total) {
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return n > total ? total : n;
}

function watchPlayerText(schedule, player) {
  const rows = watchPlayerRows(schedule, player);
  const played = rows.filter((r) => r.playing).length;
  const head = `${player} — ${schedule.code}\n${played}/${rows.length} rounds playing`;
  const body = rows
    .map((r) => (r.playing ? `${r.round}. Court ${r.court} — ${r.detail}` : `${r.round}. sitting out`))
    .join('\n');
  return `${head}\n\n${body}\n`;
}

const WATCH_TEXT_DIVIDER = '─'.repeat(14);

// Shared line formatting for both the single-round and all-rounds text views:
// numbered courts, a star on whichever one is "mine", a "Sitting" line.
function watchRoundBlock(round, me) {
  const rows = watchRoundRows(round, me);
  const courts = rows.map((r) => `${r.mine ? '★ ' : '  '}${r.court}. ${r.a} vs ${r.b}`).join('\n');
  const subs = Array.isArray(round.subs) ? round.subs : [];
  const sitting = subs.length ? `\nSitting: ${subs.join(', ')}` : '';
  return `${WATCH_TEXT_DIVIDER}\n${courts}${sitting}`;
}

// Plain text has no prev/next links, so a nameless text request would otherwise
// be stuck on one round. This returns the whole night's courts, which is what
// makes a watch Shortcut work without naming anyone.
function watchAllRoundsText(schedule, me) {
  const rounds = Array.isArray(schedule.rounds) ? schedule.rounds : [];
  const body = rounds
    .map((round, i) => `R${i + 1}\n${watchRoundBlock(round, me)}`)
    .join('\n\n');
  return `${schedule.code} — ${rounds.length} rounds\n\n${body}\n`;
}

function watchRoundText(schedule, roundNo, me) {
  const round = schedule.rounds[roundNo - 1];
  const head = `${schedule.code} — round ${roundNo}/${schedule.rounds.length}`;
  return `${head}\n${watchRoundBlock(round, me)}\n`;
}

// Sized for a ~184px watch screen: one column, large type, dark ground (OLED),
// and tap targets big enough for a fingertip.
function watchPage(title, inner) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><style>
*{margin:0;padding:0;box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{background:#000;color:#fff;font:16px/1.35 -apple-system,system-ui,sans-serif;padding:10px 9px 22px}
h1{font-size:15px;font-weight:600;color:#F0A81E;letter-spacing:.02em}
.sub{font-size:12px;color:#8b949e;margin-bottom:10px}
ol{list-style:none}
li{border-top:1px solid #23262b;padding:8px 0}
li:first-child{border-top:0}
.n{font-size:12px;color:#8b949e}
.court{font-size:12px;color:#F0A81E;font-weight:600}
.who{font-size:16px;font-weight:600;word-wrap:break-word}
.vs{font-size:15px;color:#8b949e;margin-top:2px}
.sit{color:#8b949e;font-size:14px;margin-bottom:5px}
.trow{display:flex;align-items:stretch;border-radius:12px;margin-bottom:8px;overflow:hidden;background:#0a0a0a}
.trow.mine{background:#141008}
.trow.dim{opacity:.55}
.tbar{width:4px;flex-shrink:0;background:#23262b}
.trow.mine .tbar{background:#F0A81E}
.trow .info{padding:6px 10px;flex:1}
.trow .who{font-size:20px;font-weight:600;word-wrap:break-word}
.trow.mine .who{font-size:24px;font-weight:700}
.trow.mine .vs{font-size:17px;color:#9aa0a6}
#courts{margin-bottom:96px}
#footer{position:fixed;left:0;right:0;bottom:0;background:#000;border-top:1px solid #1b1f23;
  padding:8px 9px calc(env(safe-area-inset-bottom,0px) + 8px)}
#subsbar{font-size:13px;font-weight:700;color:#F0A81E;margin-bottom:8px}
#subsbar:empty{display:none;margin-bottom:0}
nav{display:flex;gap:8px}
nav a,.alt{flex:1;display:block;text-align:center;padding:11px 6px;background:#1b1f23;color:#fff;
  border-radius:9px;text-decoration:none;font-size:14px;font-weight:600;
  transition:transform .08s ease,background-color .08s ease}
nav a:active,.alt:active{transform:scale(.94);background:#2f343b}
nav a.off{color:#4b5158}
nav a.off:active{transform:none;background:#1b1f23}
.alt{margin-top:8px;background:#23262b}
</style></head><body>${inner}</body></html>`;
}

async function handleWatchView(c) {
  const raw = String(c.req.param('code') || '').toUpperCase();
  // "current" lets a watch Shortcut be set up once and keep working every week
  // instead of being re-edited whenever a new rotation is generated. It follows
  // handleGetSchedule's rule exactly: in public mode saveCurrentSchedule never
  // writes the key, so resolving it would only return another group's data.
  const isCurrent = raw === 'CURRENT';
  if (!isCurrent && !WATCH_CODE_RE.test(raw)) return c.text('Bad schedule code\n', { status: 400 });

  const schedule = isCurrent ? await loadWatchPointerSchedule(c) : await loadSchedule(c.env, raw);
  if (!schedule || !Array.isArray(schedule.rounds) || !schedule.rounds.length) {
    return c.text('Schedule not found\n', { status: 404 });
  }
  // Links must keep the pseudo-code so prev/next stay set-and-forget, but the
  // page shows the real code it resolved to.
  const code = isCurrent ? 'current' : raw;
  const displayCode = schedule.code || raw;

  const player = (c.req.query('p') || '').trim();
  const me = (c.req.query('me') || '').trim();
  const fmt = c.req.query('fmt');
  const asText = fmt === 'txt';
  const total = schedule.rounds.length;

  // A named player gets their whole night; otherwise show one round at a time.
  const playerIsOnRoster = player
    && (schedule.players || []).some((n) => watchNameKey(n) === watchNameKey(player));

  // One name per line -- plain enough for a Shortcuts "Split Text" action to
  // turn straight into a pickable list, without the Shortcut having to parse
  // the full schedule JSON just to find the roster.
  if (fmt === 'players') {
    return c.text((schedule.players || []).join('\n') + '\n');
  }

  if (asText) {
    let body;
    if (playerIsOnRoster) body = watchPlayerText(schedule, player);
    else if (c.req.query('r')) body = watchRoundText(schedule, clampRound(c.req.query('r'), total), me);
    else body = watchAllRoundsText(schedule, me);
    return c.text(body);
  }

  const group = c.req.query('g') || '';

  let inner;
  if (playerIsOnRoster) {
    const rows = watchPlayerRows(schedule, player);
    const played = rows.filter((r) => r.playing).length;
    // The viewer just named themselves, so "All courts" carries that identity
    // forward as `me` (not `p`, which would just bounce back to this same
    // whole-night view) -- otherwise the self-aware round view below would
    // only ever be reachable by hand-editing the URL.
    const allCourtsHref = `/w/${encodeURIComponent(code)}?${['me=' + encodeURIComponent(player), group && `g=${encodeURIComponent(group)}`].filter(Boolean).join('&')}`;
    inner = `<h1>${escapeHtml(player)}</h1>`
      + `<div class="sub">${played} of ${total} rounds · ${escapeHtml(displayCode)}</div><ol>`
      + rows.map((r) => (r.playing
        ? `<li><span class="n">${r.round}</span> <span class="court">Court ${r.court}</span>`
          + `<div class="who">${escapeHtml(r.detail)}</div></li>`
        : `<li><span class="n">${r.round}</span> <span class="sit">sitting out</span></li>`)).join('')
      + `</ol><a class="alt" href="${allCourtsHref}">All courts</a>`;
  } else {
    const roundNo = clampRound(c.req.query('r'), total);
    const meKey = watchNameKey(me);
    const nameOrYou = (n) => (meKey && watchNameKey(n) === meKey ? 'You' : escapeHtml(n));
    // Ticket-stub cards: every court gets the same two-line team/vs-opponents
    // treatment (not just mine collapsed to one muted line), so the roster
    // stays readable at a glance and scales to any number of courts by
    // scrolling the page -- the amber bar + larger type is what marks mine,
    // not a different, denser layout for everyone else.
    //
    // All rounds are pre-rendered here and shipped in one response; Prev/Next
    // swap between them with inline JS instead of reloading from the server --
    // a watch's network hop is the whole reason per-tap pagination felt slow.
    const roundBlocks = schedule.rounds.map((round) => {
      const rows = watchSelfCourtRows(round, me);
      const hasMine = rows.some((r) => r.mine);
      return rows.map((r) => {
        const aText = r.a.map(nameOrYou).join(' + ');
        const bText = r.b.map((n) => escapeHtml(n)).join(' + ');
        const cls = r.mine ? 'trow mine' : `trow${hasMine ? ' dim' : ''}`;
        return `<div class="${cls}"><div class="tbar"></div>`
          + `<div class="info"><div class="who">${aText}</div><div class="vs">vs ${bText}</div></div></div>`;
      }).join('');
    });
    // Sitting-out is pinned above Prev/Next instead of scrolling with the
    // court list -- whether you're sitting this one out matters as much as
    // which court you're on, and shouldn't require scrolling past every
    // court to find out.
    const roundSubsBlocks = schedule.rounds.map((round) => {
      const subs = Array.isArray(round.subs) ? round.subs : [];
      return subs.length ? `Sitting out: ${subs.map(nameOrYou).join(', ')}` : '';
    });
    // Escaping "<" keeps a name like "</script>" from breaking out of the
    // inline script -- JS parses < back to the literal character, so
    // the embedded HTML round-trips unchanged.
    const roundsJson = JSON.stringify(roundBlocks).replace(/</g, '\\u003c');
    const subsJson = JSON.stringify(roundSubsBlocks).replace(/</g, '\\u003c');
    // Reload target once more rounds exist -- extending needs a real server
    // round-trip regardless (it runs the scheduling algorithm), unlike plain
    // Prev/Next, so this one stays a page reload rather than more client JS
    // state to keep in sync.
    const nextUrl = `/w/${encodeURIComponent(displayCode)}?r=${total + 1}`
      + (me ? `&me=${encodeURIComponent(me)}` : '')
      + (group ? `&g=${encodeURIComponent(group)}` : '');

    inner = `<h1 id="rh">Round ${roundNo} / ${total}</h1>`
      + `<div id="courts">${roundBlocks[roundNo - 1]}</div>`
      + `<div id="footer"><div id="subsbar">${roundSubsBlocks[roundNo - 1]}</div>`
      + `<nav><a id="pv" href="#">‹ Prev</a><a id="nx" href="#">Next ›</a></nav></div>`
      + `<script>(function(){`
      + `var CODE=${JSON.stringify(displayCode)},NEXT=${JSON.stringify(nextUrl)};`
      + `var R=${roundsJson},S=${subsJson},i=${roundNo - 1},t=R.length;`
      + `var h=document.getElementById('rh'),c=document.getElementById('courts'),`
      + `sb=document.getElementById('subsbar'),`
      + `pv=document.getElementById('pv'),nx=document.getElementById('nx');`
      + `function draw(){h.textContent='Round '+(i+1)+' / '+t;c.innerHTML=R[i];sb.textContent=S[i];`
      + `pv.className=i>0?'':'off';`
      + `if(i<t-1){nx.className='';nx.textContent='Next ›';nx.onclick=goNext;}`
      + `else{nx.className='';nx.textContent='+5 rounds';nx.onclick=goExtend;}}`
      + `function goNext(e){e.preventDefault();if(i<t-1){i++;draw();}}`
      + `function goExtend(e){e.preventDefault();nx.className='off';nx.textContent='Generating…';nx.onclick=null;`
      + `fetch('/api/schedule/'+encodeURIComponent(CODE)+'/extend',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({count:5,baseRoundCount:t})})`
      + `.then(function(r){return r.json();}).then(function(d){if(d&&d.extended){location.href=NEXT;}`
      + `else{nx.className='';nx.textContent='Try again';nx.onclick=goExtend;}})`
      + `.catch(function(){nx.className='';nx.textContent='Try again';nx.onclick=goExtend;});}`
      + `pv.onclick=function(e){e.preventDefault();if(i>0){i--;draw();}};`
      + `draw();`
      + `})();</script>`;
  }

  return new Response(watchPage(`${displayCode} · watch`, inner), {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function createWorkerApp() {
  const app = new Hono();
  app.use('*', cors());
  app.get('/health', (c) => c.json(healthPayload()));
  app.get('/api/health', (c) => c.json(healthPayload()));
  app.post('/api/schedule', handleGenerateSchedule);
  app.get('/api/schedule/:code', handleGetSchedule);
  app.get('/api/schedule/:code/og.png', handleScheduleOgImage);
  app.get('/api/schedule/:code/stream', handleScheduleStream);
  app.post('/api/schedule/:code/extend', handleExtendSchedule);
  app.post('/api/schedule/share', handleShareSchedule);
  app.post('/api/profiles', handleProfiles);
  app.get('/api/data', handleData);
  app.get('/api/leaderboard', handleLeaderboard);
  app.get('/api/sessions', handleSessions);
  app.get('/api/player/:name', handlePlayer);
  app.post('/api/watch/current', handleSetWatchPointer);
  app.get('/w/:code', handleWatchView);
  app.get('/api/dinner/restaurants', handleListDinnerRestaurants);
  app.post('/api/dinner/restaurants', handleAddDinnerRestaurant);
  app.post('/api/dinner/restaurants/:id/visit', handleCheckOffDinnerRestaurant);
  app.post('/api/dinner/restaurants/:id/unvisit', handleUnvisitDinnerRestaurant);
  return app;
}

export {
  addToScheduleIndex,
  buildRoundCourts,
  buildShareUrl,
  canonicalPlayerName,
  conflictPair,
  createQrDataUrl,
  createWorkerApp,
  generateRounds,
  generateScheduleCode,
  getLayout,
  greedyMatch,
  handleData,
  handleExtendSchedule,
  handleGenerateSchedule,
  handleGetSchedule,
  handleLeaderboard,
  handlePlayer,
  handleProfiles,
  handleSessions,
  handleShareSchedule,
  handleScheduleStream,
  healthPayload,
  loadCurrentSchedule,
  loadPlayerAliases,
  loadPlayerRegistry,
  loadSchedule,
  loadScheduleIndex,
  matchPartnersRespectingConflicts,
  matchPath,
  normalizePath,
  normalizePlayerKey,
  registerPlayers,
  savePlayerRegistry,
  shuffle,
  sportLabel,
  normalizeSport,
  ScheduleRoom,
  teamKey,
  teamOk,
};

const workerApp = createWorkerApp();

export default {
  fetch: (request, env, ctx) => workerApp.fetch(request, env, ctx),
};
