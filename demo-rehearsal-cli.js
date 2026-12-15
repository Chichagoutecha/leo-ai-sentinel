'use strict';

const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { PREFIX, createDemoRehearsal } = require('./etoro-demo-rehearsal');
const { createDemoJournal } = require('./demo-execution-journal');
const { createEligibilityClient, createEligibilityRegistry } = require('./etoro-instrument-eligibility');
const { createWorldEquityUniverse } = require('./world-equity-universe');
const { parseExclusionReasons } = require('./trade-universe-policy');
const watchlist = require('./watched-instruments');

const split = value => String(value || '').split(',').map(part => part.trim().toUpperCase()).filter(Boolean);

async function main(env, [command, code, ...extra]) {
  const credentialFile = env.ETORO_DEMO_OAUTH_RESPONSE_FILE;
  const grant = credentialFile ? JSON.parse(await fs.readFile(credentialFile, 'utf8')) : null;
  const bearer = typeof grant?.access_token === 'string' ? grant.access_token : null;
  const scopes = String(grant?.scope || '').split(/\s+/);
  const writeVerified = Boolean(bearer && scopes.some(scope =>
    ['etoro-public:demo:write', 'etoro-public:trade.demo:write'].includes(scope)) &&
    !scopes.some(scope => ['etoro-public:real:write', 'etoro-public:trade.real:write'].includes(scope)));
  const apiKey = env.ETORO_DEMO_API_KEY;
  const userKey = env.ETORO_DEMO_USER_KEY;
  const auth = bearer ? { Authorization: 'Bearer ' + bearer } : { 'x-api-key': apiKey, 'x-user-key': userKey };
  const armed = env.DEMO_REHEARSAL_ARMED === 'true' && env.TRADING_MODE === 'DEMO' && env.ETORO_ACCOUNT_ENV === 'DEMO';
  const credentialsPresent = Boolean(bearer || apiKey && userKey);
  const journal = createDemoJournal(env.DEMO_REHEARSAL_JOURNAL_DIR);

  function call(method, route, body, requestId = randomUUID(), timeoutMs = 8000) {
    return fetch(PREFIX + route, {
      method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { ...auth, 'x-request-id': requestId, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  }
  async function request(method, route, body, requestId = randomUUID()) {
    const response = await call(method, route, body, requestId);
    return { ok: response.ok, status: response.status, requestId, data: await response.json().catch(() => null) };
  }

  async function twelve(route, params) {
    if (!env.TWELVE_DATA_API_KEY) return null;
    const url = new URL(route, 'https://api.twelvedata.com');
    url.search = new URLSearchParams(params);
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(4000),
      headers: { Authorization: 'apikey ' + env.TWELVE_DATA_API_KEY } });
    return response.ok ? response.json() : null;
  }
  async function fetchFx(currency) {
    const symbol = currency + '/USD';
    const data = await twelve('/exchange_rate', { symbol });
    if (data?.symbol !== symbol || !Number.isSafeInteger(data.timestamp) || data.timestamp <= 0 ||
      data.timestamp > Date.now() / 1000) return null;
    return { fxToUsd: data.rate, fxAt: new Date(data.timestamp * 1000).toISOString(),
      fxCurrency: currency, fxSource: 'TWELVE_DATA_EXCHANGE_RATE' };
  }

  const registry = createEligibilityRegistry({ client: createEligibilityClient({
    env: { ETORO_ACCOUNT_ENV: 'DEMO', ETORO_API_KEY: apiKey, ETORO_USER_KEY: userKey },
    demo: true, demoBearer: bearer
  }), ttlMs: 120000 });
  const universe = createWorldEquityUniverse({
    marketCredentialsAvailable: () => credentialsPresent,
    async request(url, timeoutMs) {
      const response = await call('GET', url.slice(PREFIX.length), undefined, undefined, timeoutMs);
      return { response, data: await response.json().catch(() => null) };
    },
    // The full scan already supplies catalog identity. Rehearsal selection then
    // verifies the exact listing, security type and current quote.
    analyze: async () => ({ status: 'CATALOG_DISCOVERY' }),
    fetchSecurity: ({ symbol, mic }) => twelve('/stocks', { symbol, mic_code: mic })
  });
  const allowedAssets = split(env.TRADE_ALLOWED_ASSETS);
  const excludedAssets = [...split(env.TRADE_EXCLUDED_ASSETS), ...Object.keys(parseExclusionReasons(env))];
  const engine = createDemoRehearsal({ journal, request, registry, fetchFx, watchlist, allowedAssets, excludedAssets,
    expectedIdentity: env.ETORO_EXPECTED_DEMO_PORTFOLIO_ID,
    expectedAccountId: env.ETORO_EXPECTED_DEMO_ACCOUNT_ID,
    discover: snapshot => universe.cycle({ mode: 'DEMO', watchlist, allowedAssets, excludedAssets,
      positions: snapshot.positions }),
    verifyListing: listing => universe.verifyDemoListing(listing),
    credentialsPresent, writeVerified, armed });
  if (extra.length) throw Error('DEMO_USAGE');
  if (command === 'preflight' && code === undefined) return engine.preflight();
  if (command === 'reconcile' && code === undefined) return engine.reconcile();
  if (command === 'plan' && code === undefined) {
    const plan = await engine.plan();
    if (plan.confirmation) await journal.record('plan-' + plan.confirmation, plan);
    return plan;
  }
  if (/^[a-f0-9]{64}$/.test(code || '')) {
    if (command === 'buy') {
      const plan = await journal.read('plan-' + code);
      if (plan?.confirmation !== code) throw Error('DEMO_APPROVED_PLAN_NOT_FOUND');
      return engine.buy(plan);
    }
    if (command === 'close') return engine.close(code);
  }
  throw Error('DEMO_USAGE');
}

main(process.env, process.argv.slice(2)).then(result => {
  console.log(JSON.stringify(result, null, 2));
  if (result.state === 'BLOCKED' || result.state === 'RECONCILIATION_REQUIRED') process.exitCode = 2;
}).catch(error => {
  // Avoid printing upstream bodies, filesystem paths and credential-bearing errors.
  console.error(JSON.stringify({ state: 'BLOCKED', reason: /^DEMO_[A-Z0-9_,.]+$/.test(error.message) ?
    error.message : 'DEMO_LOCAL_OR_NETWORK_ERROR' }));
  process.exitCode = 1;
});
