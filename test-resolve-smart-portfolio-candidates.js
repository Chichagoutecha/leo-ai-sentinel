'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { resolveSmartPortfolioCandidates } = require('./resolve-smart-portfolio-candidates');

const env = { ETORO_API_KEY: 'test-key', ETORO_USER_KEY: 'test-user' };

test('resolves the full snapshot via exact read-only queries and classifies WGLD.L separately', async () => {
  let calls = 0;
  let waits = 0;
  const report = await resolveSmartPortfolioCandidates({
    env,
    wait: async milliseconds => { assert.equal(milliseconds, 1500); waits++; },
    fetchImpl: async (url, options) => {
      assert.equal(url.origin + url.pathname, 'https://public-api.etoro.com/api/v1/market-data/search');
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      assert.ok(url.searchParams.get('fields').includes('instrumentId'));
      const symbol = url.searchParams.get('internalSymbolFull');
      const instrumentId = 20000 + ++calls;
      return { ok: true, json: async () => ({ items: [{ instrumentId, internalSymbolFull: symbol }] }) };
    }
  });
  assert.equal(calls, 54);
  assert.equal(waits, 53);
  assert.equal(report.analysisCandidates.filter(row => row.category === 'ETF').length, 18);
  assert.equal(report.analysisCandidates.filter(row => row.category === 'STOCK').length, 35);
  assert.equal(report.results.find(row => row.symbol === 'WGLD.L').category, 'ETC');
  assert.equal(report.analysisCandidates.some(row => row.symbol === 'WGLD.L'), false);
  assert.equal(report.buyAuthorization, 'NOT_EVALUATED');
});

test('rejects shared instrument IDs and partial ticker matches', async () => {
  let calls = 0;
  const report = await resolveSmartPortfolioCandidates({
    env, wait: async () => {},
    fetchImpl: async url => {
      const symbol = url.searchParams.get('internalSymbolFull');
      const id = ++calls;
      const internalSymbolFull = id === 3 ? symbol + '.US' : symbol;
      return { ok: true, json: async () => ({ items: [{ instrumentId: Math.max(2, id), internalSymbolFull }] }) };
    }
  });
  assert.deepEqual(report.results.slice(0, 3).map(row => row.reason),
    ['DUPLICATE_INSTRUMENT_ID', 'DUPLICATE_INSTRUMENT_ID', 'NO_EXACT_SYMBOL_MATCH']);
  assert.equal(report.analysisCandidates.length, 50);
});

test('stops cleanly on missing credentials, account access failures and provider quota', async () => {
  let calls = 0;
  const unused = await resolveSmartPortfolioCandidates({ env: {}, fetchImpl: async () => { calls++; } });
  assert.equal(calls, 0);
  assert.equal(unused.stopReason, 'CREDENTIALS_ABSENT');
  assert.equal(unused.analysisCandidates.length, 0);

  for (const [status, reason] of [[401, 'AUTHENTICATION_REQUIRED'], [403, 'ACCESS_DENIED'], [429, 'RATE_LIMITED']]) {
    calls = 0;
    const report = await resolveSmartPortfolioCandidates({
      env, wait: async () => {},
      fetchImpl: async () => { calls++; return { ok: false, status }; }
    });
    assert.equal(calls, 1);
    assert.equal(report.stopReason, reason);
    assert.ok(report.results.slice(1).every(row => row.status === 'NOT_CHECKED'));
    assert.equal(report.analysisCandidates.length, 0);
  }
});
