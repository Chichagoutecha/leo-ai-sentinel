'use strict';

const { assessPaperEquity } = require('./paper-equity-eligibility');
const MARKET = 'https://public-api.etoro.com/api/v1/market-data';
const FIELDS = ['instrumentId', 'internalSymbolFull', 'instrumentTypeID', 'exchangeID',
  'isActiveInPlatform', 'isDelisted', 'isHiddenFromClient', 'isInternalInstrument'].join(',');
const DISCOVER_LIMIT = 500;
const ANALYSIS_LIMIT = 30;
const PAGE_SIZE = 25;
const CATALOG_REQUEST_LIMIT = 26;
const MARKET_REQUEST_LIMIT = 60;
const CATALOG_TTL_MS = 6 * 3600000;
const CYCLE_TIMEOUT_MS = 50000;
const id = value => Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
const validSymbol = value => typeof value === 'string' && /^[A-Z0-9][A-Z0-9.:-]{0,31}$/.test(value);

function listingOf(row, exchange, stockType, at) {
  if (!id(row?.instrumentId) || !validSymbol(row.internalSymbolFull) ||
      row.exchangeID !== exchange.id || row.instrumentTypeID !== stockType ||
      row.isActiveInPlatform !== true || row.isDelisted !== false ||
      row.isHiddenFromClient !== false || row.isInternalInstrument !== false) return null;
  return { instrumentId: row.instrumentId, symbol: row.internalSymbolFull, exchangeId: exchange.id,
    venue: exchange.name, category: 'STOCK', source: MARKET + '/search', observedAt: at };
}

function createWorldEquityUniverse({ request, analyze, eligibilityRegistry, marketCredentialsAvailable,
  clock = Date.now, dataOrigin = 'AUTHENTICATED_ETORO' }) {
  let catalog = null;
  let pageCursor = 0;
  let analysisCursor = 0;
  let heldCursor = 0;
  let lastReport = null;
  let running = null;
  let providerCooldownUntil = 0;
  const pages = new Map();
  const known = new Map();
  const pending = new Map();
  const requestTimes = [];

  async function get(path, params, deadline, reason = 'MARKET_DATA_UNAVAILABLE') {
    const now = clock();
    while (requestTimes.length && now - requestTimes[0] >= 60000) requestTimes.shift();
    if (now >= deadline) return { reason: 'CYCLE_TIME_BUDGET' };
    if (now < providerCooldownUntil || requestTimes.length >= MARKET_REQUEST_LIMIT) return { reason: 'MARKET_DATA_QUOTA' };
    requestTimes.push(now);
    try {
      const url = new URL(MARKET + path);
      url.search = new URLSearchParams(params);
      const { response, data } = await request(url.toString(), Math.min(4000, deadline - now));
      const remaining = response.headers?.get('ratelimit-remaining');
      if (response.status === 429 || (remaining !== null && remaining !== undefined && Number(remaining) <= 5)) {
        const seconds = Number(response.headers?.get('retry-after') || response.headers?.get('ratelimit-reset') || 60);
        providerCooldownUntil = clock() + Math.min(3600000, Math.max(1000, (seconds || 60) * 1000));
      }
      if (!response.ok) return { reason: response.status === 429 ? 'MARKET_DATA_QUOTA' :
        [401, 403].includes(response.status) ? 'MARKET_DATA_ACCESS_DENIED' : reason, httpStatus: response.status };
      return { data };
    } catch {
      return { reason: 'MARKET_DATA_NETWORK_OR_TIMEOUT' };
    }
  }

  async function getCatalog(deadline) {
    if (catalog && clock() - catalog.at < CATALOG_TTL_MS) return catalog;
    const exchanges = await get('/exchanges', {}, deadline);
    if (exchanges.reason) return exchanges;
    const types = await get('/instrument-types', {}, deadline);
    if (types.reason) return types;
    const typeRows = types.data?.instrumentTypes;
    const stockTypes = Array.isArray(typeRows) ? typeRows.filter(row =>
      /^stocks?$/i.test(row?.instrumentTypeDescription) && id(row?.instrumentTypeID)) : [];
    const rows = exchanges.data?.exchangeInfo;
    if (!Array.isArray(rows) || stockTypes.length !== 1) return { reason: 'CATALOG_SCHEMA_UNVERIFIED' };
    const venues = rows.filter(row => id(row?.exchangeID) && typeof row.exchangeDescription === 'string' &&
      row.exchangeDescription.length > 0 && row.exchangeDescription.length <= 100)
      .map(row => ({ id: row.exchangeID, name: row.exchangeDescription })).sort((a, b) => a.id - b.id);
    if (!venues.length || new Set(venues.map(row => row.id)).size !== venues.length) return { reason: 'EXCHANGE_IDENTITIES_UNVERIFIED' };
    catalog = { venues, stockType: stockTypes[0].instrumentTypeID, at: clock() };
    return catalog;
  }

  async function run({ mode, watchlist = {}, allowedAssets = [], excludedAssets = [],
    positions = [], paperEvidence = {}, maxQuoteAgeMs = 30 * 60000 }) {
    const now = clock();
    const deadline = now + CYCLE_TIMEOUT_MS;
    const report = { observedAt: new Date(now).toISOString(), dataOrigin, executionAttempted: false,
      limits: { discovered: DISCOVER_LIMIT, analyzed: ANALYSIS_LIMIT }, venues: [], newListings: [], papers: [],
      held: [], totals: { discovered: 0, analyzed: 0, deferred: 0, blocked: 0 }, etfs: { policy: 'SEPARATE_FROM_ORDINARY_EQUITIES', held: [] } };
    const heldIds = new Set(positions.map(row => row.instrumentId).filter(id));
    const trackedIds = new Set(Object.values(watchlist));
    for (const instrumentId of heldIds) {
      const position = positions.find(row => row.instrumentId === instrumentId);
      const tracked = known.get(instrumentId);
      const row = { instrumentId, symbol: tracked?.symbol || position.asset || null,
        venue: tracked?.venue ?? null, legacyMonitored: trackedIds.has(instrumentId) };
      (position.category === 'ETF' ? report.etfs.held : report.held).push(row);
    }
    const source = marketCredentialsAvailable() ? await getCatalog(deadline) : { reason: 'CREDENTIALS_ABSENT' };
    if (source.reason) return { ...report, status: source.reason, httpStatus: source.httpStatus ?? null };
    const { venues, stockType } = source;
    const stats = new Map(venues.map(exchange => [exchange.id, {
      exchangeId: exchange.id, venue: exchange.name, status: 'NOT_VISITED', discovered: 0,
      analyzed: 0, deferred: 0, blocked: 0, rejectedRows: 0, catalogTotal: null
    }]));
    const seen = new Map();
    const exhausted = new Set();
    const coldStart = known.size === 0;
    for (let reads = 0; reads < CATALOG_REQUEST_LIMIT && seen.size < DISCOVER_LIMIT &&
      exhausted.size < venues.length; reads++) {
      const exchange = venues[pageCursor++ % venues.length];
      if (exhausted.has(exchange.id)) { reads--; continue; }
      const state = pages.get(exchange.id) || { number: 1, items: null };
      if (state.items?.length && clock() - state.loadedAt > CATALOG_TTL_MS) state.items = null;
      const stat = stats.get(exchange.id);
      if (!state.items?.length) {
        const page = await get('/search', { fields: FIELDS, pageSize: PAGE_SIZE, pageNumber: state.number,
          exchangeID: exchange.id, instrumentTypeID: stockType, isActiveInPlatform: true,
          isDelisted: false, isHiddenFromClient: false, isInternalInstrument: false, sort: 'instrumentId' }, deadline);
        if (page.reason) {
          stat.status = page.reason;
          if (['MARKET_DATA_QUOTA', 'MARKET_DATA_ACCESS_DENIED', 'CYCLE_TIME_BUDGET'].includes(page.reason)) break;
          exhausted.add(exchange.id);
          continue;
        }
        const { items, totalItems } = page.data || {};
        if (page.data?.page !== state.number || !Array.isArray(items) || items.length > PAGE_SIZE ||
            page.data.pageSize !== PAGE_SIZE || !Number.isSafeInteger(totalItems) || totalItems < items.length) {
          stat.status = 'SEARCH_PAGINATION_UNVERIFIED';
          exhausted.add(exchange.id);
          continue;
        }
        state.items = items.map(raw => listingOf(raw, exchange, stockType, new Date(clock()).toISOString()));
        stat.rejectedRows += state.items.filter(row => row === null).length;
        if (items.length && state.items.every(row => row === null)) {
          stat.status = 'SEARCH_FILTERS_OR_IDENTITY_UNVERIFIED';
          exhausted.add(exchange.id);
          pages.delete(exchange.id);
          continue;
        }
        state.total = totalItems;
        state.loadedAt = clock();
        state.lastPage = state.number * PAGE_SIZE >= totalItems || items.length === 0;
        pages.set(exchange.id, state);
      }
      stat.catalogTotal = state.total;
      stat.status = state.total === 0 ? 'NO_STOCKS_RETURNED' : 'STOCK_CATALOG_AVAILABLE';
      while (state.items.length && seen.size < DISCOVER_LIMIT) {
        const row = state.items.shift();
        if (!row) continue;
        const previous = known.get(row.instrumentId);
        if (previous && (previous.exchangeId !== row.exchangeId || previous.symbol !== row.symbol)) {
          stat.rejectedRows++;
          continue;
        }
        if (!seen.has(row.instrumentId)) {
          seen.set(row.instrumentId, row);
          stat.discovered++;
        }
        if (!previous) {
          if (known.size >= 12000) {
            const oldest = known.keys().next().value;
            known.delete(oldest);
            pending.delete(oldest);
          }
          if (!coldStart) report.newListings.push({ ...row, classification: 'FIRST_SEEN_IN_CATALOG' });
        }
        known.set(row.instrumentId, row);
        pending.set(row.instrumentId, row);
      }
      if (!state.items.length) {
        if (state.lastPage) exhausted.add(exchange.id);
        state.number = state.lastPage ? 1 : state.number + 1;
      }
    }

    report.baseline = coldStart;
    const queues = new Map(venues.map(exchange => [exchange.id, []]));
    for (const row of pending.values()) {
      if (clock() - Date.parse(row.observedAt) > CATALOG_TTL_MS) {
        pending.delete(row.instrumentId);
        continue;
      }
      queues.get(row.exchangeId)?.push(row);
    }
    // Held instruments stay visible even when the exchange or eligibility source is unavailable.
    for (const entry of report.held) {
      const row = known.get(entry.instrumentId);
      if (!row) continue;
      entry.symbol = row.symbol;
      entry.venue = row.venue;
      if (entry.legacyMonitored) continue;
      const queue = queues.get(row.exchangeId);
      if (!queue) continue;
      queues.set(row.exchangeId, [row, ...queue.filter(item => item.instrumentId !== row.instrumentId)]);
    }
    const unclassifiedHeld = report.held.filter(row => !row.legacyMonitored && !known.has(row.instrumentId));
    const heldOffset = unclassifiedHeld.length ? heldCursor % unclassifiedHeld.length : 0;
    const rotatedHeld = [...unclassifiedHeld.slice(heldOffset), ...unclassifiedHeld.slice(0, heldOffset)];
    const heldBatch = rotatedHeld.slice(0, 5);
    heldCursor += heldBatch.length;
    const selected = heldBatch.map(row => ({
      ...row, symbol: row.symbol === 'UNKNOWN' ? null : row.symbol,
      exchangeId: null, category: 'UNCLASSIFIED', source: 'PORTFOLIO_INSTRUMENT_ID'
    }));
    if (unclassifiedHeld.length) stats.set(null, { exchangeId: null, venue: null,
      status: 'HELD_VENUE_UNVERIFIED', discovered: 0, analyzed: 0,
      deferred: unclassifiedHeld.length, blocked: 0, rejectedRows: 0, catalogTotal: null });
    for (let empty = 0; selected.length < ANALYSIS_LIMIT && empty < venues.length;) {
      const venue = venues[analysisCursor++ % venues.length];
      const row = queues.get(venue.id).shift();
      if (row) { selected.push(row); empty = 0; }
      else empty++;
    }
    const reservePaper = ['PAPER', 'SHADOW'].includes(mode);
    const candidate = reservePaper ? selected.find(row => !heldIds.has(row.instrumentId) &&
      !trackedIds.has(row.instrumentId) && !Object.hasOwn(watchlist, row.symbol) &&
      !allowedAssets.includes(row.symbol) && !excludedAssets.includes(row.symbol)) : null;
    if (candidate) {
      const { data, reason } = await get('/search', { fields: FIELDS, pageSize: 10,
        pageNumber: 1, internalSymbolFull: candidate.symbol }, deadline);
      const matching = Array.isArray(data?.items) ? data.items.filter(row =>
        row.internalSymbolFull === candidate.symbol) : [];
      const exact = data?.page === 1 && data.totalItems === data.items?.length && matching.length === 1
        ? listingOf(matching[0], { id: candidate.exchangeId, name: candidate.venue }, stockType, new Date(clock()).toISOString()) : null;
      const rate = exact?.instrumentId === candidate.instrumentId ?
        await get('/instruments/rates', { instrumentIds: candidate.instrumentId }, deadline) : null;
      let eligibility;
      if (exact?.instrumentId === candidate.instrumentId && deadline - clock() >= 8000) {
        const refresh = await eligibilityRegistry.refresh({ instrumentIds: [candidate.instrumentId], currency: 'USD' });
        eligibility = { ...eligibilityRegistry.inspect(candidate), httpStatus: refresh?.httpStatus };
      }
      const rates = Array.isArray(rate?.data?.rates) ? rate.data.rates.filter(row =>
        (row.instrumentID ?? row.instrumentId) === candidate.instrumentId) : [];
      const found = rates.length === 1 ? rates[0] : null;
      const quote = found ? { instrumentId: candidate.instrumentId, bid: found.bid, ask: found.ask,
        observedAt: found.date, source: MARKET + '/instruments/rates',
        reportedConversionRateAsk: found.conversionRateAsk } : undefined;
      const evidence = typeof paperEvidence === 'function' ? paperEvidence(candidate) : paperEvidence;
      report.papers.push(assessPaperEquity({
        ...evidence, mode, listing: candidate, exact: exact || { reason },
        watchlist, allowedAssets, excludedAssets, quote, eligibility, now: clock(), dataOrigin,
        maxAgeMs: maxQuoteAgeMs, verifyAmount: operation => eligibilityRegistry.inspect({ ...candidate, operation }).technicalEligibility
      }));
    }

    if (candidate) {
      const stat = stats.get(candidate.exchangeId);
      stat.paperTested = 1;
      stat.paperBlocked = Number(report.papers[0].status === 'BLOCKED');
    }
    report.analyses = [];
    for (const row of selected) {
      const stat = stats.get(row.exchangeId);
      const liveRow = known.get(row.instrumentId);
      if (row.exchangeId !== null && (!liveRow || clock() - Date.parse(liveRow.observedAt) > CATALOG_TTL_MS)) continue;
      const result = await analyze(row, (path, params) => get(path, params, deadline));
      const deferred = ['MARKET_DATA_QUOTA', 'CYCLE_TIME_BUDGET'].includes(result.reason);
      if (deferred) continue;
      pending.delete(row.instrumentId);
      if (row.exchangeId === null) stat.deferred--;
      if (result.reason) stat.blocked++;
      else stat.analyzed++;
      report.analyses.push({ ...row, ...result, held: heldIds.has(row.instrumentId) });
    }
    for (const row of pending.values()) {
      const stat = stats.get(row.exchangeId);
      if (stat) stat.deferred++;
    }
    report.venues = [...stats.values()];
    report.totals = Object.fromEntries(['discovered', 'analyzed', 'deferred', 'blocked'].map(key =>
      [key, report.venues.reduce((sum, venue) => sum + venue[key], 0)]));
    report.registered = known.size;
    return { ...report, status: 'CYCLE_COMPLETE' };
  }

  return {
    status: () => lastReport,
    cycle(options) {
      if (running) return running;
      running = run(options).then(report => { lastReport = report; return report; })
        .finally(() => { running = null; });
      return running;
    }
  };
}

module.exports = { createWorldEquityUniverse };
