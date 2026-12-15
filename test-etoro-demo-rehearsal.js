'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createDemoJournal } = require('./demo-execution-journal');
const { createDemoRehearsal, PNL } = require('./etoro-demo-rehearsal');
const { createEligibilityClient, createEligibilityRegistry } = require('./etoro-instrument-eligibility');
const { createWorldEquityUniverse } = require('./world-equity-universe');

const at = Date.parse('2026-12-15T12:00:00Z');
const listing = { instrumentId: 123, symbol: 'PAPERTEST.L', venue: 'London', exchangeId: 1 };
const position = { positionID: 456, instrumentID: 123, amount: 10, units: 1, leverage: 1, isBuy: true, orderID: 789 };
const candidate = {
  listing, security: { instrumentId: 123, type: 'ORDINARY_SHARE' }, referenceCurrency: 'GBX',
  quote: { instrumentId: 123, bid: 798, ask: 800, observedAt: new Date(at).toISOString(),
    reportedConversionRateAsk: 0.0125 }
};
const eligibility = { currency: 'USD', notFoundInstrumentIds: [], notFoundSymbols: [], eligibilities: [{
  instrumentId: 123, symbol: listing.symbol, allowOpenPosition: true, allowClosePosition: true,
  requiresW8Ben: false, allowedOrderQuantityType: 'Both', unitsQuantityType: 'FractionalUnits',
  minPositionExposure: 10, maxUnitsPerOrder: 100, leverageConfigs: [{
    settlementType: 'REAL', direction: 'LONG', leverageValues: [1], isPotential: false, minPositionAmount: 10
  }]
}] };
const filled = { orderId: 789, portfolioId: 7, accountId: 71, action: 'open', transaction: 'buy', orderCurrency: 'usd',
  status: { name: 'Filled' }, requestedAmount: 10, asset: { instrumentId: 123, symbol: listing.symbol,
    settlementType: 'real', leverage: 1 }, positionExecutions: [{
    positionId: 456, state: 'open', remainingUnits: 1, openingData: { units: 1 }
  }] };
const closed = { orderID: 987, statusID: 3,
  positions: [{ positionID: 456, units: 1, occurred: new Date(at).toISOString() }] };

async function setup(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-demo-test-'));
  t.after(() => fs.rm(directory, { force: true, recursive: true }));
  const journal = createDemoJournal(directory);
  const remote = { id: 7, open: null, close: null, pending: [], positions: [],
    onBuy: null, onClose: null, currency: 'GBX', costs: [], cash: 100, writes: [], minimum: 10 };
  const registry = createEligibilityRegistry({ clock: () => at, client: createEligibilityClient({
    env: { ETORO_ACCOUNT_ENV: 'DEMO' }, demo: true, demoBearer: 'TEST_ONLY', clock: () => at,
    fetchImpl: async (url, options) => {
      assert.equal(url, 'https://public-api.etoro.com/api/v2/trading/info/demo/eligibility');
      assert.equal(options.headers.Authorization, 'Bearer TEST_ONLY');
      assert.deepEqual(JSON.parse(options.body), { instrumentIds: [123], symbols: [], currency: 'USD' });
      const result = structuredClone(eligibility);
      result.eligibilities[0].leverageConfigs[0].minPositionAmount = remote.minimum;
      return new Response(JSON.stringify(result));
    }
  }) });
  async function request(method, route, body, requestId = 'synthetic-read') {
    function response(data, status = 200) { return { ok: status < 300, status, data, requestId }; }
    if (method === 'GET' && route === PNL) return response({ clientPortfolio: {
      portfolioId: remote.id, accountId: 71, credit: remote.cash, positions: remote.positions, orders: remote.pending,
      ordersForOpen: [], ordersForClose: [], mirrors: []
    } });
    if (method === 'POST' && route === '/api/v2/trading/info/demo/costs') {
      return response({ instrumentId: 123, symbol: listing.symbol, costs: remote.costs });
    }
    if (method === 'POST') {
      const side = body.action === 'open' ? 'buy' : 'close';
      assert.equal((await journal.read(side)).requestId, requestId, 'intent visible before simulated broker call');
      remote.writes.push({ route, body, requestId });
      if (side === 'buy') {
        assert.equal(route, '/api/v2/trading/execution/demo/orders');
        return response(remote.onBuy ? await remote.onBuy() : { orderId: 789, referenceId: requestId });
      }
      assert.equal(route, '/api/v1/trading/execution/demo/market-close-orders/positions/456');
      assert.deepEqual(body, { InstrumentID: 123 });
      return response(remote.onClose ? await remote.onClose() : { orderForClose: { orderID: 987, positionID: 456 } });
    }
    if (route.startsWith('/api/v2/trading/info/demo/orders:lookup?referenceId=')) {
      return remote.open ? response(remote.open) : response(null, 404);
    }
    if (route === '/api/v1/trading/info/demo/close-orders/987') return response(remote.close);
    assert.fail('Unexpected endpoint ' + route);
  }
  function boot(overrides) {
    return createDemoRehearsal({ journal, request, registry, expectedIdentity: '7', expectedAccountId: '71',
      credentialsPresent: true, writeVerified: true, armed: true, clock: () => at,
      watchlist: { OTHER: 20 }, allowedAssets: ['OTHER'], excludedAssets: [],
      discover: async () => ({ status: 'CYCLE_COMPLETE', demoListings: [listing] }),
      verifyListing: async () => ({ ...candidate, referenceCurrency: remote.currency }),
      fetchFx: async () => ({ fxToUsd: 1.25, fxAt: new Date(at).toISOString(), fxCurrency: 'GBP', fxSource: 'FIXTURE' }),
      ...overrides });
  }
  return { journal, remote, boot };
}

test('rehearsal reconciles an out-of-list GBX buy and full close through exact broker IDs and units', async t => {
  const { boot, remote } = await setup(t);
  const engine = boot();
  const plan = await engine.plan();
  assert.equal(plan.proposal.amountUsd, 10);
  assert.equal(plan.quote.askUsd, 10);
  assert.equal(plan.quote.unit, 'GBX');
  remote.onBuy = () => {
    remote.positions = [position];
    remote.open = filled;
    return {};
  };
  const open = await engine.buy(plan);
  assert.equal(open.state, 'OPEN_CONFIRMED');
  assert.equal(open.proof.orderId, 789);
  assert.equal(open.proof.position.positionId, 456);
  await assert.rejects(engine.close(open.closeConfirmation, { partialUnits: 0.5 }), /DEMO_PARTIAL_CLOSE_BLOCKED/);
  remote.onClose = () => {
    remote.close = closed;
    return { orderForClose: { orderID: 987, positionID: 456 } };
  };
  const unchanged = await engine.close(open.closeConfirmation);
  assert.equal(unchanged.state, 'RECONCILIATION_REQUIRED', 'HTTP OK and order details do not prove disappearance');
  await assert.rejects(boot().close(open.closeConfirmation), /DEMO_INTENT_ALREADY_RECORDED/);
  remote.positions = [];
  remote.id = 8;
  await assert.rejects(boot().reconcile(), /DEMO_PORTFOLIO_IDENTITY_UNVERIFIED/);
  remote.id = 7;
  remote.close = { ...closed, positions: [{ ...closed.positions[0], units: 0.5 }] };
  assert.equal((await boot().reconcile()).state, 'RECONCILIATION_REQUIRED');
  remote.close = closed;
  const close = await boot().reconcile();
  assert.equal(close.state, 'CLOSED_CONFIRMED');
  assert.equal(close.proof.orderId, 987);
  assert.equal(close.proof.closedUnits, 1);
  assert.equal(remote.writes.length, 2);
});

test('restart before a response is saved reconciles the original request and never resends', async t => {
  const { boot, journal, remote } = await setup(t);
  const interruptedJournal = { ...journal, async record(name, value) {
    if (name === 'buy-response' || name === 'close-response') throw Error('SIMULATED_CRASH');
    return journal.record(name, value);
  } };
  const engine = boot({ journal: interruptedJournal });
  const plan = await engine.plan();
  await assert.rejects(engine.buy(plan), /SIMULATED_CRASH/);
  assert.equal(await journal.read('buy-response'), null);
  const restarted = boot();
  assert.equal((await restarted.reconcile()).state, 'RECONCILIATION_REQUIRED');
  await assert.rejects(restarted.buy(plan), /DEMO_INTENT_ALREADY_RECORDED/);
  remote.positions = [position];
  remote.open = filled;
  const opened = await restarted.reconcile();
  assert.equal(opened.state, 'OPEN_CONFIRMED');
  await assert.rejects(engine.close(opened.closeConfirmation), /SIMULATED_CRASH/);
  assert.equal(await journal.read('close-response'), null);
  remote.positions = [];
  remote.close = closed;
  remote.open = { orderId: 987, portfolioId: 7, accountId: 71, action: 'close', transaction: 'sell',
    asset: { instrumentId: 123 }, positionsToClose: [456] };
  assert.equal((await boot().reconcile()).state, 'CLOSED_CONFIRMED');
  assert.equal(remote.writes.length, 2);
});

test('failed journal write blocks dispatch and concurrent boots can submit at most once', async t => {
  const { boot, journal, remote } = await setup(t);
  const engine = boot();
  const plan = await engine.plan();
  const failing = boot({ journal: { ...journal, async record() { throw Error('SIMULATED_DISK_ERROR'); } } });
  await assert.rejects(failing.buy(plan), /SIMULATED_DISK_ERROR/);
  assert.equal(remote.writes.length, 0);
  remote.onBuy = () => { throw Error('SIMULATED_TRANSPORT_TIMEOUT'); };
  const racing = await Promise.allSettled([engine.buy(plan), boot().buy(plan)]);
  assert.equal(racing.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(racing.find(result => result.status === 'fulfilled').value.state, 'RECONCILIATION_REQUIRED');
  assert.equal((await journal.read('buy-response')).state, 'TRANSPORT_UNKNOWN');
  assert.equal(remote.writes.length, 1);
});

test('DEMO preflight and candidate policy fail closed on missing identity, scope, cap, pending and price unit', async t => {
  const { boot, remote } = await setup(t);
  const engine = boot();
  const plan = await engine.plan();
  await assert.rejects(boot({ credentialsPresent: false }).preflight(), /DEMO_CREDENTIALS_ABSENT/);
  await assert.rejects(boot({ writeVerified: false }).buy(plan), /DEMO_WRITE_PERMISSION_OR_ARMING_UNVERIFIED/);
  remote.id = null;
  await assert.rejects(engine.preflight(), /DEMO_PORTFOLIO_IDENTITY_UNVERIFIED/);
  remote.id = 7;
  remote.pending = [{ amount: 1 }];
  assert.match((await engine.plan()).blocked[0].reason, /DUPLICATE_OR_PENDING_ORDER/);
  remote.pending = [];
  remote.currency = 'GBP';
  assert.equal((await engine.plan()).blocked[0].reason, 'DEMO_QUOTE_OR_FX_UNVERIFIED');
  remote.currency = 'GBX';
  remote.costs = [{ value: 1, currency: 'USD' }];
  remote.cash = 10;
  assert.equal((await engine.plan()).blocked[0].reason, 'DEMO_CASH_OR_FRESHNESS_UNVERIFIED');
  remote.cash = 100;
  assert.match((await boot({ allowedAssets: [listing.symbol] }).plan()).blocked[0].reason, /DEMO_OUTSIDE_LISTS_REQUIRED/);
  await assert.rejects(engine.buy({ ...plan, confirmation: 'fake' }), /DEMO_BUY_APPROVAL_MISMATCH/);
  assert.equal(remote.writes.length, 0);
});

test('DEMO discovery proves listing identity against the eToro catalog and an exact reference venue', async () => {
  const security = { instrumentId: 123, internalSymbolFull: listing.symbol, exchangeID: 1,
    instrumentTypeID: 5, isActiveInPlatform: true, isDelisted: false,
    isHiddenFromClient: false, isInternalInstrument: false };
  const universe = createWorldEquityUniverse({
    dataOrigin: 'SYNTHETIC', clock: () => at, marketCredentialsAvailable: () => true,
    analyze: async () => ({}),
    async request(rawUrl) {
      const url = new URL(rawUrl);
      const endpoint = url.pathname.split('/market-data')[1];
      const data = {
        '/exchanges': { exchangeInfo: [{ exchangeID: 1, exchangeDescription: 'London' }] },
        '/instrument-types': { instrumentTypes: [{ instrumentTypeID: 5, instrumentTypeDescription: 'Stocks' }] },
        '/search': { page: 1, pageSize: Number(url.searchParams.get('pageSize')), totalItems: 1, items: [security] },
        '/instruments/rates': { rates: [{ instrumentID: 123, bid: 798, ask: 800,
          date: new Date(at).toISOString(), conversionRateAsk: 0.0125 }] }
      }[endpoint];
      assert.ok(data);
      return { data, response: { ok: true } };
    },
    async fetchSecurity(lookup) {
      assert.deepEqual(lookup, { mic: 'XLON', symbol: 'PAPERTEST' });
      return { status: 'ok', data: [{ symbol: 'PAPERTEST', mic_code: 'XLON', type: 'Common Stock', currency: 'GBX' }] };
    }
  });
  const report = await universe.cycle({ mode: 'DEMO', watchlist: { OTHER: 20 }, allowedAssets: ['OTHER'] });
  assert.equal(report.demoListings.length, 1);
  assert.equal(report.executionAttempted, false);
  assert.equal((await universe.verifyDemoListing(report.demoListings[0])).security.type, 'ORDINARY_SHARE');
  assert.equal((await universe.verifyDemoListing({ ...listing, instrumentId: 124 })).reason, 'DEMO_EXACT_LISTING_UNVERIFIED');
});
