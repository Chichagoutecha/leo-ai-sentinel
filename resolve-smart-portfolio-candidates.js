'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { SEARCH_ENDPOINT, resolveSearchMatch } = require('./analysis-candidate-discovery');
const snapshot = require('./smart-portfolio-candidates.json');

async function resolveSmartPortfolioCandidates({
  env = process.env,
  fetchImpl = global.fetch,
  wait = delay,
  now = () => new Date().toISOString()
} = {}) {
  const symbols = snapshot.portfolios.flatMap(({ name, source, category, symbols }) =>
    symbols.map(symbol => ({ symbol, category, portfolio: name, compositionSource: source }))
  );
  const results = [];
  let stopReason = env.ETORO_API_KEY && env.ETORO_USER_KEY ? null : 'CREDENTIALS_ABSENT';

  for (const [index, row] of symbols.entries()) {
    if (stopReason) {
      results.push({ ...row, status: 'NOT_CHECKED', reason: stopReason });
      continue;
    }
    if (index > 0) await wait(1500);

    const url = new URL(SEARCH_ENDPOINT);
    url.search = new URLSearchParams({
      internalSymbolFull: row.symbol,
      fields: 'instrumentId,internalSymbolFull,displayname',
      pageSize: '5'
    });
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        headers: {
          'x-api-key': env.ETORO_API_KEY,
          'x-user-key': env.ETORO_USER_KEY,
          'x-request-id': randomUUID()
        }
      });
      if (!response.ok) {
        const reason = ({ 401: 'AUTHENTICATION_REQUIRED', 403: 'ACCESS_DENIED', 429: 'RATE_LIMITED' })[response.status];
        await response.body?.cancel();
        results.push({ ...row, status: 'UNVERIFIED', reason: reason || 'CATALOG_HTTP_FAILURE', httpStatus: response.status });
        if (reason) stopReason = reason;
        continue;
      }

      const match = resolveSearchMatch(await response.json(), row.symbol, now());
      if (match.candidate?.instrumentId) {
        results.push({ ...row, status: 'EXACT_MATCH', instrumentId: match.candidate.instrumentId,
          identitySource: SEARCH_ENDPOINT, checkedAt: match.candidate.observedAt });
      } else {
        results.push({ ...row, status: match.status, reason: match.reason });
      }
    } catch {
      results.push({ ...row, status: 'UNVERIFIED', reason: 'CATALOG_LOOKUP_FAILED' });
    }
  }

  const idCounts = new Map();
  for (const row of results) {
    if (row.status === 'EXACT_MATCH') idCounts.set(row.instrumentId, (idCounts.get(row.instrumentId) || 0) + 1);
  }
  for (const row of results) {
    if (row.status === 'EXACT_MATCH' && idCounts.get(row.instrumentId) > 1) {
      row.status = 'UNVERIFIED';
      row.reason = 'DUPLICATE_INSTRUMENT_ID';
    }
  }
  const analysisCandidates = results.filter(row => row.status === 'EXACT_MATCH' && ['ETF', 'STOCK'].includes(row.category))
    .map(({ symbol, instrumentId, category }) => ({ symbol, instrumentId, category }));
  return { compositionDate: snapshot.asOf, stopReason, results, analysisCandidates, buyAuthorization: 'NOT_EVALUATED' };
}

if (require.main === module) {
  resolveSmartPortfolioCandidates().then(report => {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    if (report.stopReason || report.results.some(row => row.status !== 'EXACT_MATCH')) process.exitCode = 1;
  }).catch(() => {
    process.stderr.write('Unable to build the eToro catalogue report.\n');
    process.exitCode = 1;
  });
}

module.exports = { resolveSmartPortfolioCandidates };
