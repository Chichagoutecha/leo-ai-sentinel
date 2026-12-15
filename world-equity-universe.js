'use strict';

const { assessPaperEquity } = require('./paper-equity-eligibility');
const MARKET = 'https://public-api.etoro.com/api/v1/market-data';
const FIELDS = ['instrumentId', 'internalSymbolFull', 'instrumentTypeID', 'exchangeID',
  'sectorNameId', 'isActiveInPlatform', 'isDelisted', 'isHiddenFromClient', 'isInternalInstrument'].join(',');
const DISCOVER_LIMIT = 500;
const ANALYSIS_LIMIT = 30;
const PAGE_SIZE = 25;
const CATALOG_REQUEST_LIMIT = 23;
const MARKET_REQUEST_LIMIT = 58;
const CATALOG_TTL_MS = 6 * 3600000;
const CYCLE_TIMEOUT_MS = 50000;
const id = value => Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
const DEFERRED_REASONS = new Set(['MARKET_DATA_QUOTA', 'CYCLE_TIME_BUDGET']);
const MARKET_PATH = /^(?:\/(?:exchanges|instrument-types|search|instruments\/rates)|\/instruments\/\d+\/history\/candles\/desc\/[A-Za-z0-9]+\/\d+)$/;

function increment(reasons, reason, count = 1) {
  reasons[reason] = (reasons[reason] || 0) + count;
}

const validSymbol = value => typeof value === 'string' && /^[A-Z0-9][A-Z0-9.:-]{0,31}$/.test(value);

function listingOf(row, exchange, stockType, at) {
  if (!id(row?.instrumentId) || !validSymbol(row.internalSymbolFull) ||
      row.exchangeID !== exchange.id || row.instrumentTypeID !== stockType ||
      row.isActiveInPlatform !== true || row.isDelisted !== false ||
      row.isHiddenFromClient !== false || row.isInternalInstrument !== false) return null;
  return { instrumentId: row.instrumentId, symbol: row.internalSymbolFull, exchangeId: exchange.id,
    venue: exchange.name, category: 'STOCK', sector: id(row.sectorNameId) ? String(row.sectorNameId) : null, source: MARKET + '/search', observedAt: at };
}

// Match the exact symbol on the exact venue in the reference feed. A provider's
// broad "Stocks" type does not establish that the security is an ordinary share.
const REFERENCE_VENUES = [
  [/^(NASDAQ|THE NASDAQ STOCK MARKET|NASDAQ STOCK MARKET)$/i, 'XNAS', ''],
  [/^(NYSE|NEW YORK STOCK EXCHANGE)$/i, 'XNYS', ''],
  [/^(LSE|LONDON|LONDON STOCK EXCHANGE)$/i, 'XLON', '.L'],
  [/^(PARIS|EURONEXT PARIS|PARIS STOCK EXCHANGE)$/i, 'XPAR', '.PA'],
  [/^(HONG KONG|HONG KONG STOCK EXCHANGE|HKEX)$/i, 'XHKG', '.HK'],
  [/^(XETRA|DEUTSCHE BÖRSE XETRA)$/i, 'XETR', '.DE'],
  [/^(AMSTERDAM|EURONEXT AMSTERDAM)$/i, 'XAMS', '.AS'],
  [/^(BRUSSELS|EURONEXT BRUSSELS)$/i, 'XBRU', '.BR'],
  [/^(MILAN|BORSA ITALIANA)$/i, 'XMIL', '.MI'],
  [/^(MADRID|BOLSA DE MADRID)$/i, 'XMAD', '.MC'],
  [/^(SIX|SIX SWISS EXCHANGE)$/i, 'XSWX', '.SW'],
  [/^(ASX|AUSTRALIAN SECURITIES EXCHANGE)$/i, 'XASX', '.AX'],
  [/^(TORONTO|TORONTO STOCK EXCHANGE|TSX)$/i, 'XTSE', '.TO'],
  [/^(STOCKHOLM|NASDAQ STOCKHOLM)$/i, 'XSTO', '.ST'],
  [/^(COPENHAGEN|NASDAQ COPENHAGEN)$/i, 'XCSE', '.CO'],
  [/^(OSLO|OSLO STOCK EXCHANGE|OSLO BØRS)$/i, 'XOSL', '.OL'],
  [/^(HELSINKI|NASDAQ HELSINKI)$/i, 'XHEL', '.HE']
];

function referenceListing(row) {
  const match = REFERENCE_VENUES.find(([name]) => name.test(row.venue?.trim()));
  if (!match) return null;
  const [, mic, suffix] = match;
  if (!suffix) return { mic, symbol: row.symbol };
  return row.symbol.endsWith(suffix) ? { mic, symbol: row.symbol.slice(0, -suffix.length) } : null;
}

function referenceSecurity(row, listing, data) {
  const matches = data?.status === 'ok' && Array.isArray(data.data)
    ? data.data.filter(item => item?.symbol === listing.symbol && item.mic_code === listing.mic) : [];
  if (matches.length !== 1 || typeof matches[0].type !== 'string') return undefined;
  return { instrumentId: row.instrumentId, type: matches[0].type === 'Common Stock' ? 'ORDINARY_SHARE' : matches[0].type,
    source: 'TWELVE_DATA_STOCKS', mic: listing.mic, symbol: listing.symbol };
}

function rateQuote(data, instrumentId) {
  const rates = Array.isArray(data?.rates) ? data.rates.filter(row =>
    (row?.instrumentID ?? row?.instrumentId) === instrumentId) : [];
  const found = rates.length === 1 ? rates[0] : null;
  return found ? { instrumentId, bid: found.bid, ask: found.ask, observedAt: found.date,
    source: MARKET + '/instruments/rates', reportedConversionRateAsk: found.conversionRateAsk } : undefined;
}

function createWorldEquityUniverse({ request, analyze, eligibilityRegistry, marketCredentialsAvailable,
  fetchSecurity, fetchFx,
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
    if (!MARKET_PATH.test(path)) return { reason: 'READ_ONLY_PATH_REQUIRED' };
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

  async function verifyDemoListing(candidate, deadline = clock() + 12000) {
    const catalogResult = await getCatalog(deadline);
    if (catalogResult.reason) return { reason: catalogResult.reason };
    const venue = catalogResult.venues.find(row => row.id === candidate.exchangeId && row.name === candidate.venue);
    const reference = referenceListing(candidate);
    if (!venue || !reference || !fetchSecurity) return { reason: 'DEMO_REFERENCE_VENUE_UNVERIFIED' };
    const { data } = await get('/search', { fields: FIELDS, pageSize: 10,
      pageNumber: 1, internalSymbolFull: candidate.symbol }, deadline);
    const matches = data?.items?.filter(row => row.internalSymbolFull === candidate.symbol);
    const exact = data?.page === 1 && data.totalItems === data.items?.length && matches?.length === 1
      ? listingOf(matches[0], venue, catalogResult.stockType, new Date(clock()).toISOString()) : null;
    if (exact?.instrumentId !== candidate.instrumentId) return { reason: 'DEMO_EXACT_LISTING_UNVERIFIED' };
    const [rates, stockData] = await Promise.all([
      get('/instruments/rates', { instrumentIds: exact.instrumentId }, deadline),
      fetchSecurity(reference)
    ]);
    const security = referenceSecurity(exact, reference, stockData);
    const stock = Array.isArray(stockData?.data) && stockData.data.find(row => row?.symbol === reference.symbol && row.mic_code === reference.mic);
    if (security?.type !== 'ORDINARY_SHARE') return { reason: 'DEMO_ORDINARY_SHARE_UNVERIFIED' };
    return { listing: exact, security, referenceCurrency: stock.currency, quote: rateQuote(rates.data, exact.instrumentId) };
  }

  async function run({ mode, watchlist = {}, allowedAssets = [], excludedAssets = [],
    positions = [], managedPositions = [], paperEvidence = {}, maxQuoteAgeMs = 30 * 60000 }) {
    const now = clock();
    const deadline = now + CYCLE_TIMEOUT_MS;
    const paperMode = ['PAPER', 'SHADOW'].includes(mode);
    const demoMode = mode === 'DEMO';
    const discoveryDeadline = now + 20000;
    const analysisDeadline = deadline - (paperMode || demoMode ? 10000 : 0);
    const report = { observedAt: new Date(now).toISOString(), dataOrigin, executionAttempted: false,
      limits: { discovered: DISCOVER_LIMIT, analyzed: ANALYSIS_LIMIT }, venues: [], newListings: [], papers: [], proposals: [], analyses: [], managedQuotes: [],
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
    const credentials = marketCredentialsAvailable();
    const managedIds = [...new Set(managedPositions.map(row => row.instrumentId).filter(id))];
    const fxByCurrency = new Map();
    for (let offset = 0; paperMode && credentials && offset < managedIds.length; offset += 100) {
      const instrumentIds = managedIds.slice(offset, offset + 100);
      const rates = await get('/instruments/rates', { instrumentIds }, discoveryDeadline);
      for (const instrumentId of instrumentIds) {
        const quote = rateQuote(rates.data, instrumentId);
        if (!quote) {
          report.managedQuotes.push({ instrumentId, reason: rates.reason || 'MANAGED_QUOTE_UNAVAILABLE' });
          continue;
        }
        const currency = managedPositions.find(row => row.instrumentId === instrumentId)?.currency;
        if (fetchFx && /^[A-Z]{3}$/.test(currency || '') && currency !== 'USD' &&
            !fxByCurrency.has(currency) && clock() + 4000 < discoveryDeadline) {
          fxByCurrency.set(currency, fetchFx(currency).catch(() => undefined));
        }
        report.managedQuotes.push({ ...quote, ...await fxByCurrency.get(currency) });
      }
    }
    const source = credentials ? await getCatalog(discoveryDeadline) : { reason: 'CREDENTIALS_ABSENT' };
    if (source.reason) return { ...report, status: source.reason, httpStatus: source.httpStatus ?? null };
    const { venues, stockType } = source;
    const stats = new Map(venues.map(exchange => [exchange.id, {
      exchangeId: exchange.id, venue: exchange.name, status: 'NOT_VISITED', discovered: 0,
      analyzed: 0, deferred: 0, blocked: 0, rejectedRows: 0, catalogTotal: null,
      rejectionReasons: {}, blockedReasons: {}, deferredReasons: {}, paperBlockedReasons: {}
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
          isDelisted: false, isHiddenFromClient: false, isInternalInstrument: false, sort: 'instrumentId' }, discoveryDeadline);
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
        const rejected = state.items.filter(row => row === null).length;
        stat.rejectedRows += rejected;
        if (rejected) increment(stat.rejectionReasons, 'CATALOG_FILTERS_OR_IDENTITY_UNVERIFIED', rejected);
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
          increment(stat.rejectionReasons, 'CATALOG_IDENTITY_CONFLICT');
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
      deferred: 0, blocked: 0, rejectedRows: 0, catalogTotal: null,
      rejectionReasons: {}, blockedReasons: {}, deferredReasons: {}, paperBlockedReasons: {} });
    for (let empty = 0; selected.length < ANALYSIS_LIMIT && empty < venues.length;) {
      const venue = venues[analysisCursor++ % venues.length];
      const row = queues.get(venue.id).shift();
      if (row) { selected.push(row); empty = 0; }
      else empty++;
    }
    const deferredById = new Map();
    for (const row of selected) {
      const stat = stats.get(row.exchangeId);
      const result = await analyze(row, (path, params) => get(path, params, analysisDeadline));
      if (DEFERRED_REASONS.has(result.reason)) {
        deferredById.set(row.instrumentId, result.reason);
        continue;
      }
      pending.delete(row.instrumentId);
      if (result.reason) {
        stat.blocked++;
        increment(stat.blockedReasons, result.reason);
      } else {
        stat.analyzed++;
      }
      report.analyses.push({ ...row, ...result, held: heldIds.has(row.instrumentId) });
    }

    const candidates = paperMode || demoMode ? report.analyses.filter(row => !row.reason && row.category === 'STOCK' && !heldIds.has(row.instrumentId) &&
      !trackedIds.has(row.instrumentId) && !Object.hasOwn(watchlist, row.symbol) &&
      !allowedAssets.includes(row.symbol) && !excludedAssets.includes(row.symbol)) : [];
    if (demoMode) report.demoListings = candidates.slice(0, 5);
    const candidate = candidates[0];
    if (paperMode && candidate) {
      const { data, reason } = await get('/search', { fields: FIELDS, pageSize: 10,
        pageNumber: 1, internalSymbolFull: candidate.symbol }, deadline);
      const matching = Array.isArray(data?.items) ? data.items.filter(row =>
        row.internalSymbolFull === candidate.symbol) : [];
      const exact = data?.page === 1 && data.totalItems === data.items?.length && matching.length === 1
        ? listingOf(matching[0], { id: candidate.exchangeId, name: candidate.venue }, stockType, new Date(clock()).toISOString()) : null;
      const exactIdentity = exact?.instrumentId === candidate.instrumentId;
      const reference = referenceListing(candidate);
      const [rate, refresh, security] = exactIdentity ? await Promise.all([
        get('/instruments/rates', { instrumentIds: candidate.instrumentId }, deadline),
        deadline - clock() >= 8000
          ? eligibilityRegistry.refresh({ instrumentIds: [candidate.instrumentId], currency: 'USD' })
          : undefined,
        reference && fetchSecurity && deadline - clock() >= 4000
          ? fetchSecurity(reference).then(data => referenceSecurity(candidate, reference, data)).catch(() => undefined)
          : undefined
      ]) : [];
      const eligibility = refresh ? { ...eligibilityRegistry.inspect(candidate), httpStatus: refresh.httpStatus }
        : exactIdentity ? eligibilityRegistry.inspect(candidate) : undefined;
      const quote = rateQuote(rate?.data, candidate.instrumentId);
      const evidence = typeof paperEvidence === 'function' ? paperEvidence(candidate) : paperEvidence;
      const verifiedSecurity = security && evidence?.security?.instrumentId === candidate.instrumentId
        ? { ...evidence.security, ...security } : security || evidence?.security;
      const assessment = assessPaperEquity({
        ...evidence, mode, listing: candidate, exact: exact || { reason },
        security: verifiedSecurity,
        watchlist, allowedAssets, excludedAssets,
        quote: quote ? { ...evidence?.quote, ...quote } : undefined,
        eligibility: eligibility ? { ...eligibility, context: evidence?.eligibility?.context } : undefined,
        now: clock(), dataOrigin,
        maxAgeMs: maxQuoteAgeMs, verifyAmount: operation => eligibilityRegistry.inspect({ ...candidate, operation }).technicalEligibility
      });
      report.papers.push(assessment);
      const stat = stats.get(candidate.exchangeId);
      stat.paperTested = 1;
      stat.paperBlocked = Number(assessment.status === 'BLOCKED');
      for (const step of assessment.steps) {
        if (step.reason) increment(stat.paperBlockedReasons, step.reason);
      }
      const reviewChecks = new Set(['listing', 'outside_lists', 'security_type', 'price', 'quote_spread']);
      const canReview = assessment.steps.every(step => !reviewChecks.has(step.step) || !step.reason);
      const spreadBps = assessment.steps.find(step => step.step === 'quote_spread')?.evidence.spreadBps;
      if (assessment.status === 'PAPER_ELIGIBLE' || canReview) {
        report.proposals.push({ mode: 'PAPER', action: 'BUY', symbol: candidate.symbol,
          instrumentId: candidate.instrumentId, venue: candidate.venue,
          status: assessment.status === 'PAPER_ELIGIBLE' ? 'PAPER_ELIGIBLE' : 'PAPER_REVIEW_REQUIRED',
          amountUsd: assessment.simulatedAmountUsd, spreadBps, executionAttempted: false });
      }
    }

    for (const row of [...pending.values(), ...unclassifiedHeld]) {
      const stat = stats.get(row.exchangeId ?? null);
      if (!stat || (row.exchangeId == null && report.analyses.some(item => item.instrumentId === row.instrumentId))) continue;
      stat.deferred++;
      increment(stat.deferredReasons, deferredById.get(row.instrumentId) || 'ANALYSIS_ROTATION');
    }
    report.venues = [...stats.values()];
    report.totals = Object.fromEntries(['discovered', 'analyzed', 'deferred', 'blocked'].map(key =>
      [key, report.venues.reduce((sum, venue) => sum + venue[key], 0)]));
    report.registered = known.size;
    return { ...report, status: 'CYCLE_COMPLETE' };
  }

  return {
    status: () => lastReport,
    verifyDemoListing,
    cycle(options) {
      if (running) return running;
      running = run(options).then(report => { lastReport = report; return report; })
        .finally(() => { running = null; });
      return running;
    }
  };
}

module.exports = { createWorldEquityUniverse };
