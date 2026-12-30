'use strict';

const { createTraderReadClient } = require('./etoro-trader-observer');
const { validId, validUsername, normalizePortfolio } = require('./trader-observer');

const LOOKBACK_DAYS = 30;
const SOURCE = 'ETORO_POPULAR_INVESTOR_OPEN_POSITIONS';
const SYMBOL_PATTERN = /^[A-Z0-9][A-Z0-9.:-]{0,23}$/;
const CATEGORIES = new Map([['STOCKS', 'STOCK'], ['STOCK', 'STOCK'], ['ETF', 'ETF'], ['ETFS', 'ETF']]);
const STOP_REASONS = new Set([
  'CREDENTIALS_ABSENT', 'UNAUTHORIZED',
  'PROVIDER_QUOTA', 'READ_QUOTA_OR_COOLDOWN', 'CREDENTIAL_CONTEXT_CHANGED'
]);

function rankedInvestors(data) {
  if (!Array.isArray(data?.results)) return [];
  const ids = new Set();
  const names = new Set();
  const investors = [];
  for (const row of data.results.slice(0, 5)) {
    if (row?.type !== 'trader' || !validId(row.cid) || !validUsername(row.username)
        || !Number.isSafeInteger(row.copiers) || row.copiers <= 0) continue;
    const name = row.username.toLowerCase();
    if (ids.has(row.cid) || names.has(name)) continue;
    ids.add(row.cid);
    names.add(name);
    investors.push({ cid: row.cid, username: row.username, copiers: row.copiers });
  }
  return investors.sort((a, b) => b.copiers - a.copiers);
}

function recentDirectPurchases(data, now) {
  const snapshot = normalizePortfolio(data);
  const copied = new Set((Array.isArray(data?.positions) ? data.positions : [])
    .filter(row => validId(row?.socialTradeId) || validId(row?.parentPositionId))
    .map(row => row.positionId));
  const since = now - LOOKBACK_DAYS * 86400000;
  return snapshot.positions.filter(row => {
    const opened = Date.parse(row.reportedOpenAt);
    return row.container === 'DIRECT' && !copied.has(row.positionId) && row.isBuy === true
      && row.leverage === 1 && opened >= since && opened <= now;
  });
}

async function discoverPopularInvestorCandidates({ client = createTraderReadClient(), clock = Date.now } = {}) {
  const now = clock();
  const observedAt = new Date(now).toISOString();
  const report = {
    observedAt, lookbackDays: LOOKBACK_DAYS, source: SOURCE, executionAttempted: false,
    coverage: 'VISIBLE_OPEN_POSITIONS_ONLY', status: 'UNAVAILABLE', reason: null,
    investors: [], instruments: [], unresolvedInstrumentIds: [], analysisCandidates: []
  };
  const ranking = await client.read('popularRankings');
  const investors = rankedInvestors(ranking.data);
  if (!investors.length) {
    report.reason = ranking.reason || 'NO_RANKED_INVESTORS';
    return report;
  }

  const byInstrument = new Map();
  for (const investor of investors) {
    const result = await client.read('portfolio', investor);
    const visible = Array.isArray(result.data?.positions);
    report.investors.push({ ...investor, status: visible ? 'VISIBLE' : 'UNAVAILABLE',
      reason: visible ? null : result.reason || 'PORTFOLIO_SCHEMA_UNAVAILABLE' });
    if (STOP_REASONS.has(result.reason)) {
      report.reason = result.reason;
      break;
    }
    if (!visible) continue;
    for (const position of recentDirectPurchases(result.data, now)) {
      if (!byInstrument.has(position.instrumentId)) byInstrument.set(position.instrumentId, new Map());
      const holders = byInstrument.get(position.instrumentId);
      const prior = holders.get(investor.cid);
      if (!prior || position.reportedOpenAt > prior.latestReportedOpenAt) {
        holders.set(investor.cid, { ...investor, latestReportedOpenAt: position.reportedOpenAt });
      }
    }
  }

  const instrumentIds = [...byInstrument.keys()].sort((a, b) => a - b);
  const incomplete = investors.length < 5 || report.investors.some(row => row.status !== 'VISIBLE');
  if (report.reason) {
    report.unresolvedInstrumentIds = instrumentIds;
    return report;
  }
  if (!report.investors.some(row => row.status === 'VISIBLE')) {
    report.reason = 'NO_PORTFOLIO_ACCESS';
    return report;
  }

  const catalog = new Map();
  for (let offset = 0; offset < instrumentIds.length; offset += 100) {
    const batch = instrumentIds.slice(offset, offset + 100);
    const result = await client.read('securities', { instrumentIds: batch });
    if (!Array.isArray(result.data?.results) || result.data.pagination?.hasNext === true) {
      report.reason = result.reason || 'CATALOG_RESPONSE_INCOMPLETE';
      break;
    }
    const requested = new Set(batch);
    for (const row of result.data.results) {
      if (!requested.has(row?.instrumentId)) continue;
      catalog.set(row.instrumentId, catalog.has(row.instrumentId) ? null : row);
    }
  }

  for (const instrumentId of instrumentIds) {
    const row = catalog.get(instrumentId);
    const symbol = String(row?.symbol || '').trim().toUpperCase();
    if (!row || typeof row.type !== 'string' || !SYMBOL_PATTERN.test(symbol)) {
      report.unresolvedInstrumentIds.push(instrumentId);
      continue;
    }
    const category = CATEGORIES.get(row.type.trim().toUpperCase());
    if (!category) continue;
    const holders = [...byInstrument.get(instrumentId).values()];
    report.instruments.push({ instrumentId, symbol, category, investors: holders,
      investorCount: holders.length, latestReportedOpenAt: holders.map(holder => holder.latestReportedOpenAt).sort().at(-1) });
  }
  report.instruments.sort((a, b) => b.investorCount - a.investorCount
    || b.latestReportedOpenAt.localeCompare(a.latestReportedOpenAt) || a.instrumentId - b.instrumentId);
  const symbolCounts = new Map();
  for (const { symbol } of report.instruments) symbolCounts.set(symbol, (symbolCounts.get(symbol) || 0) + 1);
  report.ambiguousSymbols = [...symbolCounts].filter(([, count]) => count > 1).map(([symbol]) => symbol);
  report.analysisCandidates = report.instruments.filter(row => symbolCounts.get(row.symbol) === 1)
    .map(({ instrumentId, symbol, category }) => ({ instrumentId, symbol, category, source: SOURCE, observedAt }));
  report.status = incomplete || report.reason || report.unresolvedInstrumentIds.length || report.ambiguousSymbols.length
    ? 'PARTIAL' : 'COLLECTED';
  return report;
}

if (require.main === module) {
  discoverPopularInvestorCandidates().then(report => {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    if (report.status !== 'COLLECTED') process.exitCode = 1;
  }).catch(() => {
    process.stderr.write('Unable to build the eToro Popular Investor report.\n');
    process.exitCode = 1;
  });
}

module.exports = { discoverPopularInvestorCandidates };
