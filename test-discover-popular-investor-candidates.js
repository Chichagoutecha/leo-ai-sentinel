'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createTraderReadClient } = require('./etoro-trader-observer');
const { discoverPopularInvestorCandidates } = require('./discover-popular-investor-candidates');

const clock = () => Date.parse('2026-12-30T12:00:00Z');
const trader = cid => ({ cid, username: 'investor' + cid, type: 'trader', copiers: 100 - cid });
const position = (positionId, instrumentId, extra = {}) => ({
  positionId, instrumentId, isBuy: true, leverage: 1, openTimestamp: '2026-12-26T14:00:00Z', ...extra
});
const security = (instrumentId, symbol, type) => ({ instrumentId, symbol, type });

test('uses official read endpoints and counts unique investors for recent direct long instruments', async () => {
  const calls = [];
  const env = { ETORO_API_KEY: 'test-app', ETORO_USER_KEY: 'test-user' };
  const fetchImpl = async (input, request) => {
    const url = new URL(input);
    calls.push(url.pathname);
    assert.equal(url.origin, 'https://public-api.etoro.com');
    assert.equal(request.method, 'GET');
    assert.equal(request.redirect, 'error');
    if (url.pathname.endsWith('/rankings')) {
      assert.equal(url.searchParams.get('sort'), '-copiers');
      assert.equal(url.searchParams.get('popularInvestor'), 'true');
      assert.equal(url.searchParams.get('pageSize'), '5');
      return Response.json({ results: [1, 2, 3, 4, 5].map(trader) });
    }
    if (url.pathname.endsWith('/investor1/portfolio/live')) {
      return Response.json({
        positions: [position(1, 10), position(2, 10), position(3, 20),
          position(4, 30, { isBuy: false }), position(5, 40, { leverage: 2 }),
          position(6, 50, { openTimestamp: '2026-11-18T12:00:00Z' }),
          position(7, 60, { openTimestamp: '2027-01-01T10:00:00Z' }),
          position(8, 70, { parentPositionId: 300 }), position(9, 80)],
        socialTrades: [{ socialTradeId: 123, positions: [position(10, 90)] }]
      });
    }
    if (url.pathname.endsWith('/portfolio/live')) {
      return Response.json({ positions: url.pathname.includes('/investor2/') ? [position(11, 10)] : [] });
    }
    assert.equal(url.pathname, '/api/v2/market-data/instruments');
    assert.equal(url.searchParams.get('instrumentsIds'), '10,20,80');
    return Response.json({ results: [
      security(80, 'BTC', 'Crypto'), security(20, 'ETF.L', 'ETF'), security(10, 'STOCK.PA', 'Stocks')
    ], pagination: { hasNext: false } });
  };
  const report = await discoverPopularInvestorCandidates({
    client: createTraderReadClient({ env, clock, fetchImpl }), clock
  });
  assert.equal(report.status, 'COLLECTED');
  assert.equal(calls.length, 7);
  assert.deepEqual(report.analysisCandidates.map(({ symbol, category }) => [symbol, category]),
    [['STOCK.PA', 'STOCK'], ['ETF.L', 'ETF']]);
  assert.equal(report.instruments[0].investorCount, 2);
  assert.equal(report.instruments[1].investorCount, 1);
  assert.equal(report.instruments[0].latestReportedOpenAt, '2026-12-26T14:00:00.000Z');
  assert.equal(report.executionAttempted, false);
});

test('stops collecting on a provider quota response and returns no export', async () => {
  const calls = [];
  const client = {
    async read(kind, selector) {
      calls.push(kind);
      if (kind === 'popularRankings') return { data: { results: [trader(1), trader(2), trader(3)] } };
      if (selector.cid === 1) return { data: { positions: [position(1, 10)] } };
      return { data: null, reason: 'PROVIDER_QUOTA' };
    }
  };
  const report = await discoverPopularInvestorCandidates({ client, clock });
  assert.deepEqual(calls, ['popularRankings', 'portfolio', 'portfolio']);
  assert.equal(report.reason, 'PROVIDER_QUOTA');
  assert.deepEqual(report.unresolvedInstrumentIds, [10]);
  assert.deepEqual(report.analysisCandidates, []);
});

test('continues past inaccessible profiles and rejects ambiguous catalogue identities', async () => {
  const client = {
    async read(kind, selector) {
      if (kind === 'popularRankings') return { data: { results: [trader(1), trader(2), trader(3)] } };
      if (kind === 'securities') return { data: { results: [
        security(10, 'ABC', 'Stocks'), security(20, 'ABC', 'ETF'), security(30, 'SAFE', 'ETF'),
        security(40, 'FIRST', 'Stocks'), security(40, 'SECOND', 'Stocks')
      ] } };
      if (selector.cid === 2) return { data: null, reason: 'FORBIDDEN_PRIVACY_UNPROVEN' };
      return { data: { positions: [position(1, 10), position(2, 20), position(3, 30), position(4, 40)] } };
    }
  };
  const report = await discoverPopularInvestorCandidates({ client, clock });
  assert.equal(report.status, 'PARTIAL');
  assert.equal(report.investors[2].status, 'VISIBLE');
  assert.deepEqual(report.unresolvedInstrumentIds, [40]);
  assert.deepEqual(report.ambiguousSymbols, ['ABC']);
  assert.deepEqual(report.analysisCandidates.map(row => row.symbol), ['SAFE']);
});

test('without credentials the report is unavailable and makes zero network requests', async () => {
  const client = createTraderReadClient({ env: {}, clock, fetchImpl: async () => assert.fail('Unexpected GET') });
  const report = await discoverPopularInvestorCandidates({ client, clock });
  assert.equal(report.status, 'UNAVAILABLE');
  assert.equal(report.reason, 'CREDENTIALS_ABSENT');
  assert.deepEqual(report.analysisCandidates, []);
});
