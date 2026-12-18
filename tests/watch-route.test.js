'use strict';

// Covers handleWatchView as an actual HTTP route, not just its extracted
// helpers (tests/watch-view.test.js already covers those). The Apple Watch
// Shortcut (shortcuts/) depends on two exact contracts here: `?fmt=players`
// returning one name per line for its "pick name" step, and the `?me=`
// round view returning the ticket-stub card markup (.trow/.tbar/.who/.vs,
// #footer/#subsbar) its final "Open URL" step renders. Both are easy to
// break silently while touching handleWatchView for unrelated reasons, since
// nothing else in the suite exercises the route end to end.
//
// Same extraction approach as tests/trulioo-route-handlers.test.js: no
// express/hono listener, loadSchedule/loadWatchPointerSchedule are swapped
// for stubs so no real KV is needed.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { extractDeclaration } = require('./helpers/load-scheduler');

const REPO_ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(REPO_ROOT, 'worker', 'src', 'index.js'), 'utf8');

const SCHEDULE = {
  code: 'BADM-5GQX',
  numCourts: 2,
  players: ['Ann', 'Ben', 'Cal', 'Dee'],
  rounds: [
    { subs: [], courts: [{ a: ['Ann', 'Ben'], b: ['Cal', 'Dee'], singles: false }] },
    { subs: [], courts: [{ a: ['Cal', 'Ben'], b: ['Ann', 'Dee'], singles: false }] },
  ],
};

function buildContext() {
  const context = vm.createContext({
    Array, Object, String, Number, JSON, Response, URL, URLSearchParams,
  });
  for (const name of [
    'escapeHtml', 'watchNameKey', 'findPlayerInRound', 'watchPlayerRows',
    'watchRoundRows', 'watchSelfCourtRows', 'clampRound', 'watchPlayerText',
    'WATCH_TEXT_DIVIDER', 'watchRoundBlock', 'watchRoundText', 'watchAllRoundsText',
    'watchPage', 'WATCH_CODE_RE', 'handleWatchView',
  ]) {
    const code = extractDeclaration(src, name);
    assert.ok(code, `${name} not found in worker/src/index.js`);
    vm.runInContext(code, context);
  }
  return context;
}

// `loadSchedule`/`loadWatchPointerSchedule` are the only KV-touching free
// variables handleWatchView calls -- stubbed directly rather than faking KV,
// same reasoning as tests/trulioo-route-handlers.test.js's fakeKvContext.
function fakeRouteContext({ code = 'BADM-5GQX', schedule = SCHEDULE, query = {} } = {}) {
  const context = buildContext();
  context.loadSchedule = async (_env, c) => (schedule && c === schedule.code ? schedule : null);
  context.loadWatchPointerSchedule = async () => schedule;
  context.__c = {
    req: {
      param: (key) => (key === 'code' ? code : undefined),
      query: (key) => query[key],
    },
    env: {},
    text: (body, init) => new Response(body, {
      status: (init && init.status) || 200,
      headers: { 'content-type': 'text/plain; charset=utf-8', ...(init && init.headers) },
    }),
  };
  return context;
}

async function run(context) {
  return vm.runInContext('handleWatchView(__c)', context);
}

test('?fmt=players returns one name per line, for the Shortcut name-picker', async () => {
  const context = fakeRouteContext({ query: { fmt: 'players' } });
  const res = await run(context);
  assert.strictEqual(res.status, 200);
  const body = await res.text();
  assert.strictEqual(body, 'Ann\nBen\nCal\nDee\n');
});

test('?fmt=players on the "current" pseudo-code resolves via the watch pointer', async () => {
  const context = fakeRouteContext({ code: 'CURRENT', query: { fmt: 'players' } });
  const res = await run(context);
  assert.strictEqual(res.status, 200);
  assert.strictEqual(await res.text(), 'Ann\nBen\nCal\nDee\n');
});

test('round view (no fmt) renders the ticket-stub card markup the Shortcut opens', async () => {
  const context = fakeRouteContext({ query: {} });
  const res = await run(context);
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('content-type'), 'text/html; charset=utf-8');
  const body = await res.text();
  assert.match(body, /class="trow[^"]*"/, 'must render ticket-stub rows');
  assert.match(body, /class="tbar"/);
  assert.match(body, /class="who">Ann \+ Ben</);
  assert.match(body, /class="vs">vs Cal \+ Dee</);
  assert.match(body, /id="footer"/, 'nav must be pinned in the fixed footer');
  assert.match(body, /id="subsbar"/);
});

test('?me= highlights that player\'s own court with the "mine" class', async () => {
  const context = fakeRouteContext({ query: { me: 'Dee' } });
  const res = await run(context);
  const body = await res.text();
  assert.match(body, /class="trow mine"/, 'Dee\'s court must be marked mine');
  // Dee is shown as "You", not their own name, on their own court.
  assert.match(body, /class="who">You \+ Cal</);
});

test('a named player on the roster gets their whole-night view instead of a round', async () => {
  const context = fakeRouteContext({ query: { p: 'Ann' } });
  const res = await run(context);
  const body = await res.text();
  assert.match(body, /<h1>Ann<\/h1>/);
  assert.match(body, /All courts/);
});

test('malformed codes and missing schedules fail closed, not with a crash', async () => {
  const bad = fakeRouteContext({ code: 'not-a-code', query: {} });
  const badRes = await run(bad);
  assert.strictEqual(badRes.status, 400);

  const missing = fakeRouteContext({ code: 'BADM-ZZZZ', schedule: null, query: {} });
  const missingRes = await run(missing);
  assert.strictEqual(missingRes.status, 404);
});
