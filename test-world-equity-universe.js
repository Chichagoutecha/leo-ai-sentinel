'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createEligibilityClient, createEligibilityRegistry } = require('./etoro-instrument-eligibility');
const { assessPaperEquity } = require('./paper-equity-eligibility');
const { runWorldEquityShadow } = require('./paper-world-equity-execution');
const { createWorldEquityUniverse } = require('./world-equity-universe');

const now = Date.parse('2026-12-10T12:00:00Z');
const at = new Date(now).toISOString();
const listing = { symbol: 'PAPERTEST.L', instrumentId: 123, exchangeId: 1, venue: 'London', category: 'STOCK', source: 'FIXTURE', observedAt: at };
const rawEligibility = {
  instrumentId: 123, symbol: 'PAPERTEST.L', allowOpenPosition: true, minPositionExposure: 5,
  maxUnitsPerOrder: 500, allowedOrderQuantityType: 'Both',
  leverageConfigs: [{ settlementType: 'REAL', direction: 'LONG', leverageValues: [1], isPotential: false, minPositionAmount: 5 }]
};

function fixtureRegistry(clock = () => now, requests = []) {
  const broker = createEligibilityClient({
    env: { ETORO_API_KEY: 'synthetic-api-secret', ETORO_USER_KEY: 'synthetic-user-secret' },
    clock,
    fetchImpl: async (url, options) => {
      requests.push([options.method, new URL(url).pathname]);
      assert.equal(url, 'https://public-api.etoro.com/api/v2/trading/info/eligibility');
      assert.equal(options.method, 'POST');
      assert.deepEqual(JSON.parse(options.body), { instrumentIds: [123], symbols: [], currency: 'USD' });
      return Response.json({ currency: 'USD', eligibilities: [rawEligibility], notFoundInstrumentIds: [], notFoundSymbols: [] });
    }
  });
  return createEligibilityRegistry({ client: broker, clock });
}

async function paperFixture() {
  const registry = fixtureRegistry();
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

test('catalog to SHADOW ledger: discovers, buys, marks, exits and deduplicates an out-of-list ordinary equity', async () => {
  const evidence = await paperFixture();
  const requests = [];
  let time = now;
  let listed = true;
  let bid = 798, ask = 800;
  const stock = { instrumentId: 123, internalSymbolFull: listing.symbol, exchangeID: 1,
    instrumentTypeID: 5, isActiveInPlatform: true, isDelisted: false,
    isHiddenFromClient: false, isInternalInstrument: false };
  const path = '/api/v1/market-data';
  const universe = createWorldEquityUniverse({
    dataOrigin: 'SYNTHETIC', marketCredentialsAvailable: () => true, clock: () => time,
    eligibilityRegistry: fixtureRegistry(() => time, requests),
    async request(endpoint) {
      const url = new URL(endpoint);
      requests.push(['GET', url.pathname]);
      const responses = {
        [path + '/exchanges']: { exchangeInfo: [{ exchangeID: 1, exchangeDescription: 'London' }] },
        [path + '/instrument-types']: { instrumentTypes: [{ instrumentTypeID: 5, instrumentTypeDescription: 'Stocks' }] },
        [path + '/search']: { page: 1, pageSize: Number(url.searchParams.get('pageSize')), totalItems: Number(listed), items: listed ? [stock] : [] },
        [path + '/instruments/rates']: { rates: [{ instrumentID: 123, bid, ask, date: new Date(time).toISOString() }] },
        [path + '/instruments/123/history/candles/desc/OneDay/60']: { candles: 60 }
      };
      assert.ok(Object.hasOwn(responses, url.pathname), url.pathname);
      return { response: { ok: true }, data: responses[url.pathname] };
    },
    async analyze(row, get) {
      assert.deepEqual(await get('/../../trading/execution/market-open-orders/by-amount', {}),
        { reason: 'READ_ONLY_PATH_REQUIRED' });
      const response = await get(`/instruments/${row.instrumentId}/history/candles/desc/OneDay/60`, {});
      return { latestCandleAt: at, verifiedVolumeDays: 20,
        technical: { complete: true, observations: response.data.candles, averageVolume20: 500000,
          latestClose: 800, sma20: 780, slope20PctPerCandle: 0.1 } };
    },
    async fetchFx(currency) {
      assert.equal(currency, 'GBP');
      return { fxToUsd: 1.25, fxAt: new Date(time).toISOString(), fxCurrency: currency, fxSource: 'SYNTHETIC_FX' };
    },
    async fetchSecurity(reference) {
      assert.deepEqual(reference, { mic: 'XLON', symbol: 'PAPERTEST' });
      return { status: 'ok', data: [{ symbol: 'PAPERTEST', mic_code: 'XLON', type: 'Common Stock' }] };
    }
  });
  evidence.security = { ...evidence.security, sector: 'FINANCIALS', zone: 'EUROPE', taxonomySource: 'SYNTHETIC' };
  const options = { mode: 'SHADOW', watchlist: { OTHER: 20 }, allowedAssets: ['OTHER'], paperEvidence: evidence };
  const report = await universe.cycle(options);
  assert.deepEqual(report.totals, { discovered: 1, analyzed: 1, deferred: 0, blocked: 0 });
  assert.equal(report.analyses[0].instrumentId, 123);
  assert.equal(report.papers[0].steps.find(step => step.step === 'security_type').evidence.security.source, 'TWELVE_DATA_STOCKS');
  assert.equal(report.papers[0].steps.find(step => step.step === 'outside_lists').evidence.outsideBothLists, true);
  assert.deepEqual(report.proposals.map(({ spreadBps, ...item }) => item), [{
    mode: 'PAPER', action: 'BUY', symbol: listing.symbol, instrumentId: 123,
    venue: 'London', status: 'PAPER_ELIGIBLE', amountUsd: 10, executionAttempted: false
  }]);
  assert.deepEqual(requests.map(([method, pathname]) => method + ' ' + pathname), [
    'GET ' + path + '/exchanges', 'GET ' + path + '/instrument-types',
    'GET ' + path + '/search', 'GET ' + path + '/instruments/123/history/candles/desc/OneDay/60',
    'GET ' + path + '/search', 'GET ' + path + '/instruments/rates',
    'POST /api/v2/trading/info/eligibility'
  ]);

  const policy = { maxQuoteAgeMs: 1800000, maxPositions: 5, maxOrderUsd: 10, reservePct: 20,
    caps: { instrument: 50, sector: 60, zone: 70, currency: 80 },
    minAverageTurnoverUsd: 1000000, stopLossPct: 8, takeProfitPct: 15, exitFeePct: 1 };
  const start = { currency: 'USD', cash: 25, positions: {} };
  const run = (paper, cycleReport = report, config = policy) =>
    runWorldEquityShadow({ mode: 'SHADOW', paper, report: cycleReport, policy: config, now: time });
  for (const [dimension, cap] of Object.entries(policy.caps)) {
    const blocked = run(start, report, { ...policy, caps: { ...policy.caps, [dimension]: cap / 4 } });
    assert.equal(blocked.fills.length, 0);
    assert.equal(blocked.decisions[0].details.binding, dimension.toUpperCase() + '_EXPOSURE_LIMIT');
  }
  const poorLiquidity = structuredClone(report);
  poorLiquidity.analyses[0].technical.averageVolume20 = 1;
  assert.equal(run(start, poorLiquidity).decisions[0].ruleCode, 'LIQUIDITY_UNVERIFIED_OR_BELOW_MINIMUM');
  assert.equal(run(start, report, { ...policy, reservePct: 60 }).decisions[0].details.binding, 'CASH_AFTER_RESERVE_AND_COSTS');
  assert.equal(runWorldEquityShadow({ mode: 'LIVE', paper: start, report, policy, now: time }).fills.length, 0);

  const opened = run(start);
  assert.equal(opened.fills[0].type, 'BUY');
  assert.equal(opened.fills[0].units, 1);
  assert.equal(opened.paper.cash, 14.5);
  assert.equal(opened.paper.feesPaid, 0.5);
  assert.equal(opened.paper.positions[listing.symbol].costBasis, 10.5);
  assert.equal(run(opened.paper).decisions.find(row => row.proposed.decision === 'BUY').ruleCode, 'SHADOW_SIGNAL_ALREADY_FILLED');

  listed = false;
  const managed = opened.paper.positions[listing.symbol].worldEquity;
  const managedOptions = { ...options, excludedAssets: [listing.symbol], managedPositions: [managed],
    positions: [{ instrumentId: 123, asset: listing.symbol }] };
  time += 60000;
  bid = 880;
  ask = 882;
  const markReport = await universe.cycle(managedOptions);
  assert.equal(markReport.totals.discovered, 0);
  assert.equal(markReport.managedQuotes[0].instrumentId, 123);
  const marked = run(JSON.parse(JSON.stringify(opened.paper)), markReport);
  assert.equal(marked.fills.length, 0);
  assert.equal(marked.paper.positions[listing.symbol].currentValue, 11);
  assert.equal(marked.paper.positions[listing.symbol].unrealizedPnl, 0.5);
  assert.equal(marked.decisions[0].ruleCode, 'EXIT_THRESHOLD_NOT_REACHED');

  time += 60000;
  bid = 960;
  ask = 962;
  const exitReport = await universe.cycle(managedOptions);
  const closed = run(marked.paper, exitReport);
  assert.equal(closed.fills[0].type, 'SELL');
  assert.equal(closed.decisions[0].ruleCode, 'SHADOW_TAKE_PROFIT');
  assert.deepEqual(closed.paper.positions, {});
  assert.equal(closed.paper.orders.length, 2);
  assert.equal(closed.paper.closedTrades.length, 1);
  assert.equal(closed.paper.closedTrades[0].totalFees, 0.12);
  assert.ok(Math.abs(closed.paper.realizedPnl - 1.38) < 1e-8);
  assert.ok(Math.abs(closed.paper.cash - 26.38) < 1e-8);
  assert.equal(closed.paper.feesPaid, 0.62);

  const restartedLedger = JSON.parse(JSON.stringify(closed.paper));
  const replay = run(restartedLedger);
  assert.equal(replay.decisions[0].ruleCode, 'SHADOW_SIGNAL_ALREADY_FILLED');
  assert.equal(replay.paper.cash, closed.paper.cash);
  assert.equal(run(replay.paper, exitReport).paper.orders.length, 2);
  assert.ok(requests.every(([method, pathname]) => method === 'GET' ?
    pathname.startsWith(path) : pathname === '/api/v2/trading/info/eligibility'));
});

test('the normal authenticated PAPER scan reports world equities and never calls order endpoints', async () => {
  process.env.TRADING_MODE = 'PAPER';
  process.env.BOT_SECRET = 'fixture-local-world-universe';
  process.env.ETORO_API_KEY = 'synthetic-api-secret';
  process.env.ETORO_USER_KEY = 'synthetic-user-secret';
  process.env.OPENAI_API_KEY = 'synthetic-ai-secret';
  process.env.TWELVE_DATA_API_KEY = 'synthetic-data-secret';
  const providerCalls = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, options = {}) => {
    const endpoint = new URL(url);
    const { pathname, searchParams, hostname } = endpoint;
    providerCalls.push({ hostname, pathname, method: options.method || 'GET' });
    if (hostname === 'api.twelvedata.com' && pathname === '/stocks') {
      return Response.json({ status: 'ok', data: [{ symbol: 'PAPERTEST', mic_code: 'XLON', type: 'Common Stock' }] });
    }
    if (hostname !== 'public-api.etoro.com') return Response.json({}, { status: 404 });
    if (pathname.endsWith('/pnl')) return Response.json({ clientPortfolio: {
      positions: [], credit: 100, ordersForOpen: [], ordersForClose: [], orders: []
    } });
    if (pathname.endsWith('/exchanges')) return Response.json({ exchangeInfo: [{ exchangeID: 1, exchangeDescription: 'London' }] });
    if (pathname.endsWith('/instrument-types')) return Response.json({ instrumentTypes: [{ instrumentTypeID: 5, instrumentTypeDescription: 'Stocks' }] });
    if (pathname.endsWith('/search')) return Response.json({ page: 1, pageSize: Number(searchParams.get('pageSize')),
      totalItems: 1, items: [{ instrumentId: 123, internalSymbolFull: listing.symbol, exchangeID: 1,
        instrumentTypeID: 5, isActiveInPlatform: true, isDelisted: false, isHiddenFromClient: false, isInternalInstrument: false }] });
    if (pathname.endsWith('/rates')) return Response.json({ rates: [
      { instrumentID: 123, bid: 798, ask: 800, date: new Date().toISOString() }
    ] });
    if (pathname.endsWith('/eligibility')) return Response.json({ currency: 'USD', eligibilities: [rawEligibility],
      notFoundInstrumentIds: [], notFoundSymbols: [] });
    const candlePath = pathname.match(/\/instruments\/123\/history\/candles\/desc\/([^/]+)\/(\d+)$/);
    if (candlePath) {
      const [, interval, count] = candlePath;
      const candles = Array.from({ length: Number(count) }, (_, index) => ({
        instrumentID: 123, open: 100, high: 102, low: 98, close: 100 + index / 1000, volume: 1000,
        fromDate: new Date(Date.now() - (index + 1) * 86400000).toISOString()
      }));
      return Response.json({ interval, candles: [{ instrumentId: 123, candles }] });
    }
    return Response.json({}, { status: 404 });
  };
  const ai = require('node:http').createServer((_request, response) => {
    const decision = { decision: 'HOLD', asset: 'NONE', amount_usd: 0, confidence: 90, reason: 'Fixture',
      risk_check: 'passed', council_alignment: 'not_applicable', supporting_agents: [],
      opposing_agents: [], disagreement_summary: '' };
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(decision) } }] }));
  });
  ai.listen(0, '127.0.0.1');
  await require('node:events').once(ai, 'listening');
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${ai.address().port}/v1`;
  const { app, runtimeState, WATCHLIST } = require('./index');
  const server = app.listen(0, '127.0.0.1');
  try {
    await require('node:events').once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const headers = { 'x-bot-secret': process.env.BOT_SECRET };
    const scan = await originalFetch(base + '/scan', { headers }).then(res => res.json());
    const report = scan.worldEquities;
    assert.equal(scan.decision?.decision, 'HOLD', JSON.stringify(scan).slice(0, 1000));
    assert.equal(report?.status, 'CYCLE_COMPLETE');
    assert.deepEqual(report.totals, { discovered: 1, analyzed: 1, deferred: 0, blocked: 0 });
    assert.equal(report.proposals[0]?.status, 'PAPER_REVIEW_REQUIRED');
    assert.equal(scan.worldEquityShadow.fills.length, 0);
    assert.equal(scan.worldEquityShadow.decisions[0].ruleCode, 'BROKER_EVIDENCE_INCOMPLETE');
    assert.equal(report.proposals[0]?.amountUsd, null);
    assert.equal(Object.hasOwn(WATCHLIST, listing.symbol), false);
    assert.equal(report.papers[0].steps.find(step => step.step === 'outside_lists').evidence.outsideBothLists, true);
    assert.deepEqual(report.venues[0].paperBlockedReasons.ELIGIBILITY_NOT_BOUND_TO_AGENT_PORTFOLIO, 1);
    const before = JSON.stringify(runtimeState.paperPortfolio);
    const status = await originalFetch(base + '/world-equity-status', { headers }).then(res => res.json());
    assert.deepEqual(status.report, report);
    const dedicated = await originalFetch(base + '/world-equity-scan', { method: 'POST', headers }).then(res => res.json());
    assert.equal(dedicated.status, 'CYCLE_COMPLETE');
    assert.equal(JSON.stringify(runtimeState.paperPortfolio), before);
    const brokerCalls = providerCalls.filter(call => call.hostname === 'public-api.etoro.com');
    assert.ok(brokerCalls.some(call => call.pathname === '/api/v2/trading/info/eligibility'));
    assert.ok(brokerCalls.every(({ method, pathname }) =>
      (method === 'GET' && (/^\/api\/v1\/market-data\//.test(pathname) || pathname.endsWith('/pnl'))) ||
      (method === 'POST' && pathname === '/api/v2/trading/info/eligibility')), JSON.stringify(brokerCalls));
  } finally {
    global.fetch = originalFetch;
    server.close();
    server.closeAllConnections();
    ai.close();
    ai.closeAllConnections();
  }
});
