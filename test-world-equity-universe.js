'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createEligibilityClient, createEligibilityRegistry } = require('./etoro-instrument-eligibility');
const { assessPaperEquity } = require('./paper-equity-eligibility');
const { createWorldEquityUniverse } = require('./world-equity-universe');

const now = Date.parse('2026-12-10T12:00:00Z');
const at = new Date(now).toISOString();
const listing = { symbol: 'PAPERTEST.L', instrumentId: 123, exchangeId: 1, venue: 'London', category: 'STOCK', source: 'FIXTURE', observedAt: at };
const rawEligibility = {
  instrumentId: 123, symbol: 'PAPERTEST.L', allowOpenPosition: true, minPositionExposure: 5,
  maxUnitsPerOrder: 500, allowedOrderQuantityType: 'Both',
  leverageConfigs: [{ settlementType: 'REAL', direction: 'LONG', leverageValues: [1], isPotential: false, minPositionAmount: 5 }]
};

async function paperFixture() {
  const broker = createEligibilityClient({
    env: { ETORO_API_KEY: 'synthetic-api-secret', ETORO_USER_KEY: 'synthetic-user-secret' },
    clock: () => now,
    fetchImpl: async (url, options) => {
      assert.equal(url, 'https://public-api.etoro.com/api/v2/trading/info/eligibility');
      assert.equal(options.method, 'POST');
      assert.deepEqual(JSON.parse(options.body), { instrumentIds: [123], symbols: [], currency: 'USD' });
      return Response.json({ currency: 'USD', eligibilities: [rawEligibility], notFoundInstrumentIds: [], notFoundSymbols: [] });
    }
  });
  const registry = createEligibilityRegistry({ client: broker, clock: () => now });
  await registry.refresh({ instrumentIds: [123] });
  const eligibility = registry.inspect(listing);
  return {
    mode: 'PAPER', now, dataOrigin: 'SYNTHETIC', listing, exact: listing,
    quote: { instrumentId: 123, bid: 798, ask: 800, observedAt: at, source: 'FIXTURE',
      currency: 'GBP', unit: 'GBX', unitSource: 'FIXTURE', fxToUsd: 1.25, fxAt: at, fxCurrency: 'GBP', fxSource: 'FIXTURE' },
    security: { instrumentId: 123, type: 'ORDINARY_SHARE', source: 'FIXTURE' },
    eligibility: { ...eligibility, context: { identityVerification: 'VERIFIED', portfolioId: 'SIMULATED_AGENT' } },
    verifyAmount: operation => registry.inspect({ ...listing, operation }).technicalEligibility,
    precision: { instrumentId: 123, unitStep: 0.001, amountStepUsd: 0.01, source: 'FIXTURE' },
    costs: { instrumentId: 123, amountUsd: 10, currency: 'USD', totalUsd: 0.5,
      coverage: 'COMPLETE', portfolioId: 'SIMULATED_AGENT', at, source: 'FIXTURE' },
    portfolio: { agentScoped: true, portfolioId: 'SIMULATED_AGENT', availableCashUsd: 25, currency: 'USD',
      at, source: 'FIXTURE', exposureComplete: true },
    constraints: { minOrderUsd: 10, phaseCapUsd: 10, maxOrderUsd: 10, paperSpendableCashUsd: 20,
      reserveUsd: 5, instrumentRoomUsd: 50, categoryRoomUsd: 50, bucketRoomUsd: 50, riskChecked: true }
  };
}

test('PAPER passes an ordinary out-of-list equity at $10 using GBX and exact eligibility', async () => {
  const result = assessPaperEquity(await paperFixture());
  assert.equal(result.status, 'PAPER_ELIGIBLE');
  assert.equal(result.simulatedAmountUsd, 10);
  assert.equal(result.executionAttempted, false);
  assert.equal(result.dataOrigin, 'SYNTHETIC');
  assert.equal(result.steps.find(row => row.step === 'currency_and_quote_unit').evidence.askUsd, 10);
  assert.equal(result.steps.at(-1).evidence.operation.units, 1);
});

test('broker minimum above capacity reports both amounts and the cash constraint', async () => {
  const fixture = await paperFixture();
  fixture.portfolio.availableCashUsd = 13;
  const result = assessPaperEquity(fixture);
  const size = result.steps.find(row => row.step === 'size_without_manual_target');
  assert.equal(size.reason, 'MINIMUM_EXCEEDS_CAPACITY');
  assert.equal(size.evidence.minimumUsd, 10);
  assert.equal(size.evidence.capacityUsd, 7.5);
  assert.equal(size.evidence.bindingConstraint, 'AGENT_CASH_AFTER_RESERVE_AND_COSTS');
  assert.equal(result.simulatedAmountUsd, null);
});

test('PAPER fails closed on unknown quote units, scope, precision, cost and exposure', async () => {
  const fixture = await paperFixture();
  delete fixture.quote.unit;
  delete fixture.costs;
  delete fixture.precision;
  fixture.portfolio.exposureComplete = false;
  fixture.eligibility.context = { identityVerification: 'UNVERIFIED' };
  const result = assessPaperEquity(fixture);
  const reasons = result.steps.map(row => row.reason);
  for (const reason of ['QUOTE_CURRENCY_OR_UNIT_UNVERIFIED', 'ELIGIBILITY_NOT_BOUND_TO_AGENT_PORTFOLIO',
    'ACCOUNT_BOUND_COSTS_UNVERIFIED', 'AMOUNT_OR_UNIT_INCREMENT_UNVERIFIED', 'EXPOSURE_COVERAGE_INCOMPLETE']) {
    assert.ok(reasons.includes(reason), reason);
  }
  assert.equal(result.simulatedAmountUsd, null);
});

test('ETFs, CFD x1 and DEMO or LIVE cannot pass the equity policy', async () => {
  const fixture = await paperFixture();
  fixture.eligibility.configuration.leverageConfigs[0].settlementType = 'CFD';
  const cfd = assessPaperEquity(fixture);
  assert.ok(cfd.steps.some(row => row.reason === 'REAL_LONG_X1_NOT_CONFIRMED'));
  const etf = assessPaperEquity({ ...fixture, listing: { ...listing, category: 'ETF' } });
  assert.ok(etf.steps.some(row => row.reason === 'ETF_SEPARATE'));
  for (const mode of ['DEMO', 'LIVE', 'OBSERVE']) {
    const result = assessPaperEquity({ ...fixture, mode });
    assert.equal(result.steps[0].reason, 'PAPER_MODE_REQUIRED');
    assert.equal(result.steps.length, 1);
  }
});

function catalogFixture({ always429 = false, ignoresFilters = false } = {}) {
  let clock = now;
  const requests = [];
  const makeStock = (venue, n) => ({
    instrumentId: venue * 1000 + n, internalSymbolFull: `EQ${venue}-${n}`,
    exchangeID: venue, instrumentTypeID: 5, isActiveInPlatform: true,
    isDelisted: false, isHiddenFromClient: false, isInternalInstrument: false
  });
  const universe = createWorldEquityUniverse({
    dataOrigin: 'SYNTHETIC', marketCredentialsAvailable: () => true, clock: () => clock,
    async request(endpoint) {
      const url = new URL(endpoint);
      requests.push(url.pathname);
      const params = url.searchParams;
      const response = { status: 200, ok: true };
      if (url.pathname.endsWith('/exchanges')) return { response, data: { exchangeInfo: [1, 2, 3].map(exchangeID => ({ exchangeID, exchangeDescription: `Venue ${exchangeID}` })) } };
      if (url.pathname.endsWith('/instrument-types')) return { response, data: { instrumentTypes: [{ instrumentTypeID: 5, instrumentTypeDescription: 'Stocks' }] } };
      if (url.pathname.endsWith('/search')) {
        if (always429) return { response: { status: 429, ok: false } };
        if (params.get('internalSymbolFull')) {
          const [, venue, n] = params.get('internalSymbolFull').match(/^EQ(\d)-(\d+)$/);
          return { response, data: { page: 1, pageSize: 10, totalItems: 1, items: [makeStock(Number(venue), Number(n))] } };
        }
        const venue = ignoresFilters ? 99 : Number(params.get('exchangeID'));
        const page = Number(params.get('pageNumber'));
        const pageSize = Number(params.get('pageSize'));
        let items = Array.from({ length: pageSize }, (_, i) => makeStock(venue, (page - 1) * pageSize + i + 1));
        if (page === 2) items[0] = makeStock(venue, 25);
        return { response, data: { page, pageSize, totalItems: 700, items } };
      }
      if (url.pathname.endsWith('/rates')) {
        return { response, data: { rates: [{ instrumentID: Number(params.get('instrumentIds')), bid: 9, ask: 10, date: new Date(clock).toISOString() }] } };
      }
      return { response, data: {} };
    },
    eligibilityRegistry: {
      refresh: async () => { requests.push('eligibility-info'); },
      inspect: () => ({ technicalEligibility: 'FORBIDDEN', reasons: ['HTTP_FAILURE'] })
    },
    async analyze(row, get) {
      const evidence = await get(`/instruments/${row.instrumentId}/history/candles/desc/OneDay/60`, {});
      return evidence.reason ? evidence : { technical: { observations: 60 } };
    }
  });
  return { universe, requests, advance: () => { clock += 2 * 3600000; } };
}

test('cycles rotate venues, deduplicate stable IDs and respect 500/30 without losing held stocks', async () => {
  const { universe, requests, advance } = catalogFixture();
  const options = { mode: 'PAPER', positions: [
    { instrumentId: 55555, asset: 'UNKNOWN' }, { instrumentId: 4, category: 'ETF', asset: 'ETFTEST' }
  ] };
  const first = await universe.cycle(options);
  assert.deepEqual(first.totals, { discovered: 500, analyzed: 30, deferred: 471, blocked: 0 });
  assert.equal(first.papers.length, 1);
  assert.equal(first.papers[0].steps.find(row => row.step === 'listing').status, 'PASSED');
  assert.equal(first.papers[0].steps.find(row => row.step === 'eligible_agent_long_underlying_x1').status, 'BLOCKED');
  assert.equal(first.papers[0].executionAttempted, false);
  assert.equal(first.etfs.held[0].symbol, 'ETFTEST');
  assert.ok(first.analyses.some(row => row.held && row.instrumentId === 55555));
  assert.equal(new Set(first.analyses.map(row => row.instrumentId)).size, 30);
  assert.ok(first.venues.filter(row => row.exchangeId).every(row => row.analyzed >= 9));
  assert.ok(requests.length <= 61);
  advance();
  const second = await universe.cycle({ mode: 'DEMO' });
  assert.equal(second.totals.analyzed, 30);
  assert.equal(second.papers.length, 0);
  assert.ok(second.newListings.length > 0);
  const prior = new Set(first.analyses.map(row => row.instrumentId));
  assert.ok(second.analyses.every(row => !prior.has(row.instrumentId)));
  assert.equal(requests.filter(path => path === 'eligibility-info').length, 1);
});

test('quota stops further requests and filters are verified against actual returned identity', async () => {
  const limited = catalogFixture({ always429: true });
  const report = await limited.universe.cycle({ mode: 'PAPER' });
  assert.equal(report.venues[0].status, 'MARKET_DATA_QUOTA');
  assert.equal(limited.requests.length, 3);
  assert.equal(report.totals.discovered, 0);
  const ignored = catalogFixture({ ignoresFilters: true });
  const rejected = await ignored.universe.cycle({ mode: 'PAPER' });
  assert.equal(rejected.totals.discovered, 0);
  assert.ok(rejected.venues.every(venue => venue.status === 'SEARCH_FILTERS_OR_IDENTITY_UNVERIFIED'));
});

test('without credentials the report preserves held IDs and performs zero provider calls', async () => {
  const universe = createWorldEquityUniverse({
    marketCredentialsAvailable: () => false,
    request: () => assert.fail('Unexpected provider request')
  });
  const report = await universe.cycle({ mode: 'PAPER', positions: [{ instrumentId: 123, asset: 'KNOWN' }] });
  assert.equal(report.status, 'CREDENTIALS_ABSENT');
  assert.equal(report.held[0].instrumentId, 123);
  assert.equal(report.executionAttempted, false);
});

test('the authenticated PAPER route runs only the world cycle and publishes its report', async () => {
  process.env.TRADING_MODE = 'PAPER';
  process.env.BOT_SECRET = 'fixture-local-world-universe';
  delete process.env.ETORO_API_KEY;
  delete process.env.ETORO_USER_KEY;
  const { app, runtimeState, WATCHLIST } = require('./index');
  const before = JSON.stringify(runtimeState.paperPortfolio);
  const server = app.listen(0, '127.0.0.1');
  try {
    await require('node:events').once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const headers = { 'x-bot-secret': process.env.BOT_SECRET };
    const response = await fetch(base + '/world-equity-scan', { method: 'POST', headers });
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.equal(report.status, 'CREDENTIALS_ABSENT');
    assert.equal(report.executionAttempted, false);
    const status = await fetch(base + '/world-equity-status', { headers }).then(res => res.json());
    assert.deepEqual(status.report, report);
    assert.equal(JSON.stringify(runtimeState.paperPortfolio), before);
    for (const symbol of ['LSEG.L', 'AI.PA', '0700.HK']) assert.equal(Object.hasOwn(WATCHLIST, symbol), false);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
