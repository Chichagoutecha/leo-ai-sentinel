'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { evaluateBuyPolicy } = require('./trade-universe-policy');

const PREFIX = 'https://public-api.etoro.com';
const PNL = '/api/v1/trading/info/demo/pnl';
const OPEN = '/api/v2/trading/execution/demo/orders';
const CLOSE = '/api/v1/trading/execution/demo/market-close-orders/positions/';
const ORDER_LOOKUP = '/api/v2/trading/info/demo/orders:lookup';
const CLOSE_LOOKUP = '/api/v1/trading/info/demo/close-orders/';
const COSTS = '/api/v2/trading/info/demo/costs';
const CAP_USD = 10;
const MAX_QUOTE_AGE = 120000;
const finiteMoney = value => Number.isFinite(value) && value >= 0;
const positive = value => finiteMoney(value) && value > 0;
const id = value => Number.isSafeInteger(value) && value > 0;
const upper = value => typeof value === 'string' ? value.toUpperCase() : '';
const fresh = (at, now) => now - Date.parse(at) >= 0 && now - Date.parse(at) <= MAX_QUOTE_AGE;
const moneyRoundUp = value => Math.ceil((value - 1e-9) * 100) / 100;
const requireEvidence = (condition, reason) => { if (!condition) throw Error(reason); };
const approval = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const samePortfolio = (left, right) => left.identity === right.identity && left.accountId === right.accountId;
const identityOf = value => (typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value) || id(value))
  ? String(value) : null;

function readSnapshot(result, expectedIdentity, expectedAccountId, at) {
  requireEvidence(result.ok, 'DEMO_PNL_HTTP_' + result.status);
  const client = result.data?.clientPortfolio;
  // A local setting or a route name cannot supply the broker's identity.
  const identities = [client?.portfolioId, client?.portfolioID, client?.clientPortfolioId,
    result.data?.portfolioId, result.data?.portfolioID].filter(value => value != null).map(identityOf);
  const accounts = [client?.accountId, client?.accountID, result.data?.accountId, result.data?.accountID]
    .filter(value => value != null).map(identityOf);
  requireEvidence(identities.length && identities.every(value => value === expectedIdentity) &&
    accounts.length && accounts.every(value => value === expectedAccountId), 'DEMO_PORTFOLIO_IDENTITY_UNVERIFIED');
  const arrays = ['positions', 'orders', 'ordersForOpen', 'ordersForClose', 'mirrors'];
  requireEvidence(arrays.every(key => Array.isArray(client[key])) &&
    (!Object.hasOwn(client, 'ordersForCloseMultiple') || Array.isArray(client.ordersForCloseMultiple)) &&
    finiteMoney(client.credit), 'DEMO_PNL_INCOMPLETE');
  requireEvidence(client.mirrors.length === 0, 'DEMO_PORTFOLIO_HAS_MIRRORS');
  const positions = client.positions.map(position => ({
    positionId: position?.positionID,
    instrumentId: position?.instrumentID,
    units: position?.units,
    investedUsd: position?.amount,
    leverage: position?.leverage,
    isBuy: position?.isBuy,
    orderId: id(position?.orderID) ? position.orderID : null
  }));
  requireEvidence(positions.every(position => id(position.positionId) && id(position.instrumentId) &&
    positive(position.units) && positive(position.investedUsd)) &&
    new Set(positions.map(position => position.positionId)).size === positions.length, 'DEMO_PNL_POSITION_INCOMPLETE');
  const openOrders = [...client.orders, ...client.ordersForOpen];
  const pendingCount = openOrders.length + client.ordersForClose.length + (client.ordersForCloseMultiple?.length || 0);
  // Treat overlapping pending records as an upper bound and never buy with pending orders.
  const pendingOpenUsd = openOrders.every(order => positive(order?.amount))
    ? openOrders.reduce((total, order) => total + order.amount, 0) : null;
  return { identity: expectedIdentity, accountId: expectedAccountId, at, requestId: result.requestId, httpStatus: result.status,
    cashUsd: pendingOpenUsd === null ? null : Math.max(0, client.credit - pendingOpenUsd),
    pendingCount, pendingOpenUsd, positions };
}

async function assessCandidate({ candidate, snapshot, registry, fetchFx, request, watchlist, allowedAssets,
  excludedAssets, clock }) {
  const { listing, quote, security, referenceCurrency } = candidate || {};
  requireEvidence(listing && security?.type === 'ORDINARY_SHARE' && security.instrumentId === listing.instrumentId,
    candidate?.reason || 'DEMO_ORDINARY_SHARE_UNVERIFIED');
  const { instrumentId, symbol, venue, exchangeId } = listing;
  requireEvidence(!Object.hasOwn(watchlist, symbol) && !Object.values(watchlist).includes(instrumentId) &&
    !allowedAssets.includes(symbol) && !excludedAssets.includes(symbol), 'DEMO_OUTSIDE_LISTS_REQUIRED');
  requireEvidence(snapshot.pendingOpenUsd !== null, 'DEMO_PENDING_EXPOSURE_UNVERIFIED');
  const refreshed = await registry.refresh({ instrumentIds: [instrumentId], currency: 'USD' });
  requireEvidence(refreshed.status === 'AVAILABLE' && refreshed.context?.environment === 'DEMO',
    'DEMO_ELIGIBILITY_' + (refreshed.httpStatus || refreshed.reason || refreshed.status));
  const entry = registry.inspect({ instrumentId, symbol });
  const configuration = entry.configuration;
  const contracts = configuration?.leverageConfigs?.filter(item =>
    item.settlementType === 'REAL' && item.direction === 'LONG') || [];
  const contract = contracts.length === 1 ? contracts[0] : null;
  requireEvidence(entry.identification === 'IDENTIFIED' && configuration?.allowClosePosition === true &&
    finiteMoney(contract?.minPositionAmount) && finiteMoney(configuration.minPositionExposure),
    'DEMO_REAL_LONG_CONFIGURATION_UNVERIFIED');

  // Use the reference listing's quote unit only when eToro's conversion agrees
  // with that unit, including the pence-to-pound multiplier.
  const unit = referenceCurrency === 'GBp' ? 'GBX' : referenceCurrency;
  const currency = unit === 'GBX' ? 'GBP' : unit;
  requireEvidence(/^[A-Z]{3}$/.test(currency || ''), 'DEMO_QUOTE_UNIT_UNVERIFIED');
  const fx = currency === 'USD' ? { fxToUsd: 1, fxAt: new Date(clock()).toISOString(), fxCurrency: 'USD', fxSource: 'USD' }
    : await fetchFx(currency);
  const unitToUsd = fx?.fxToUsd / (unit === 'GBX' ? 100 : 1);
  requireEvidence(quote?.instrumentId === instrumentId && positive(quote.bid) && positive(quote.ask) &&
    quote.ask >= quote.bid && fresh(quote.observedAt, clock()) && positive(unitToUsd) &&
    fx.fxCurrency === currency && fresh(fx.fxAt, clock()) && positive(quote.reportedConversionRateAsk) &&
    Math.abs(quote.reportedConversionRateAsk / unitToUsd - 1) <= 0.02, 'DEMO_QUOTE_OR_FX_UNVERIFIED');
  requireEvidence((quote.ask - quote.bid) / (quote.ask / 2 + quote.bid / 2) <= 0.007, 'DEMO_QUOTE_SPREAD_TOO_WIDE');

  // Buy by USD amount. eToro computes the filled units, which are reconciled
  // separately against the journal and the portfolio. Whole-unit products
  // also need enough cash for the next whole unit.
  const quantityType = configuration.unitsQuantityType;
  requireEvidence(['FractionalUnits', 'WholeUnits'].includes(quantityType), 'DEMO_UNIT_PRECISION_UNVERIFIED');
  const askUsd = quote.ask * unitToUsd;
  const minimum = moneyRoundUp(Math.max(0.01, contract.minPositionAmount, configuration.minPositionExposure));
  const wholeUnits = Math.ceil(minimum / askUsd);
  const amountUsd = quantityType === 'WholeUnits' ? moneyRoundUp(wholeUnits * askUsd) : minimum;
  const estimatedUnits = quantityType === 'WholeUnits' ? wholeUnits : amountUsd / askUsd;
  const committedUsd = snapshot.positions.reduce((total, position) => total + position.investedUsd, 0) + snapshot.pendingOpenUsd;
  requireEvidence(fresh(snapshot.at, clock()), 'DEMO_PORTFOLIO_STALE');
  const risk = evaluateBuyPolicy({ mode: 'DEMO', demoArmed: true, accountEnvironment: 'DEMO',
    asset: symbol, allowedAssets: [symbol], category: 'STOCK', allowedCategories: ['STOCK'],
    amount: amountUsd, minOrderUsd: minimum, maxOrderUsd: CAP_USD, quoteFresh: true,
    availableCash: snapshot.cashUsd, currentPositionCount: snapshot.positions.length,
    maxPositions: 1, duplicateOrPending: snapshot.pendingCount > 0 });
  requireEvidence(risk.allowed && committedUsd + amountUsd <= CAP_USD,
    'DEMO_RISK_BLOCKED_' + (risk.blockers.join(',') || 'EXPOSURE_CAP') + '_MIN_' + amountUsd);
  const operation = { action: 'OPEN', currency: 'USD', settlementType: 'REAL', direction: 'LONG',
    leverage: 1, orderType: 'MARKET', amount: amountUsd, units: estimatedUnits };
  requireEvidence(registry.inspect({ instrumentId, symbol, operation }).technicalEligibility === 'ALLOWED_CONFIGURATION',
    'DEMO_BROKER_AMOUNT_UNVERIFIED');

  const order = { action: 'open', transaction: 'buy', instrumentId, settlementType: 'real',
    orderType: 'mkt', leverage: 1, amount: amountUsd, orderCurrency: 'usd' };
  const costResponse = await request('POST', COSTS, order);
  const costRows = costResponse.data?.costs;
  requireEvidence(costResponse.ok && costResponse.data?.instrumentId === instrumentId &&
    costResponse.data?.symbol === symbol && Array.isArray(costRows) &&
    costRows.every(row => row.currency === 'USD' && finiteMoney(row.value)), 'DEMO_COSTS_UNVERIFIED');
  const costsUsd = costRows.reduce((total, row) => total + row.value, 0);
  requireEvidence(fresh(snapshot.at, clock()) && fresh(quote.observedAt, clock()) &&
    fresh(fx.fxAt, clock()) && snapshot.cashUsd >= amountUsd + costsUsd, 'DEMO_CASH_OR_FRESHNESS_UNVERIFIED');
  const proposal = { environment: 'DEMO', portfolioId: snapshot.identity,
    accountId: snapshot.accountId, instrumentId, symbol, venue, exchangeId, amountUsd, currency: 'USD', leverage: 1, quantityType };
  return { proposal, order, before: snapshot, confirmation: approval(proposal), costsUsd, quote: { ...quote, currency, unit, askUsd,
    fxToUsd: fx.fxToUsd, fxAt: fx.fxAt, fxSource: fx.fxSource }, eligibilityAt: entry.fetchedAt };
}

function createDemoRehearsal({ journal, request, registry, discover, verifyListing, fetchFx, expectedIdentity, expectedAccountId,
  credentialsPresent, writeVerified, armed, watchlist, allowedAssets, excludedAssets, clock = Date.now }) {
  const now = () => new Date(clock()).toISOString();
  async function snapshot() {
    requireEvidence(credentialsPresent, 'DEMO_CREDENTIALS_ABSENT');
    requireEvidence(identityOf(expectedIdentity) === expectedIdentity && identityOf(expectedAccountId) === expectedAccountId,
      'DEMO_EXPECTED_ACCOUNT_AND_PORTFOLIO_IDS_REQUIRED');
    return readSnapshot(await request('GET', PNL), expectedIdentity, expectedAccountId, now());
  }
  async function preflight() {
    return { verifiedPortfolio: await snapshot(), writeVerified, armed };
  }
  async function assess(candidate, current) {
    return assessCandidate({ candidate, snapshot: current, registry, fetchFx, request, watchlist,
      allowedAssets, excludedAssets, clock });
  }
  async function plan() {
    const current = await snapshot();
    const report = await discover(current);
    const listings = report.demoListings || [];
    const blocked = [];
    for (const listing of listings) {
      try {
        const review = await assess(await verifyListing(listing), await snapshot());
        return { ...review, discovery: report.totals, writeVerified, blocked };
      } catch (error) {
        blocked.push({ instrumentId: listing.instrumentId, symbol: listing.symbol,
          reason: /^DEMO_[A-Z0-9_,.]+$/.test(error.message) ? error.message : 'DEMO_LOCAL_OR_NETWORK_ERROR' });
      }
    }
    return { state: 'BLOCKED', reason: listings.length ? 'DEMO_NO_ELIGIBLE_ORDER' :
      report.status === 'CYCLE_COMPLETE' ? 'DEMO_DISCOVERED_CANDIDATE_MISSING' : 'DEMO_DISCOVERY_' + report.status,
    portfolio: current, discovery: report.totals, blocked, writeVerified };
  }
  async function dispatch(side, intent, endpoint, body) {
    requireEvidence(await journal.record(side, intent), 'DEMO_INTENT_ALREADY_RECORDED');
    let acknowledgement = { at: now(), httpStatus: null, orderId: null, state: 'TRANSPORT_UNKNOWN' };
    try {
      const response = await request('POST', endpoint, body, intent.requestId);
      const data = response.data;
      const orderId = side === 'buy' ? data?.orderId : data?.orderForClose?.orderID;
      const correlated = side === 'buy' ? data?.referenceId === intent.requestId :
        data?.orderForClose?.positionID === intent.positionId;
      acknowledgement = { at: now(), httpStatus: response.status,
        orderId: response.ok && correlated && id(orderId) ? orderId : null,
        state: response.ok ? 'ACKNOWLEDGED_PENDING_VERIFICATION' : 'HTTP_RESPONSE_PENDING_VERIFICATION' };
    } catch {
      // The order might already exist at eToro. Never resend it.
    }
    await journal.record(side + '-response', acknowledgement);
    return reconcile();
  }
  async function buy(approvedPlan) {
    requireEvidence(armed && writeVerified, 'DEMO_WRITE_PERMISSION_OR_ARMING_UNVERIFIED');
    requireEvidence(!await journal.read('buy'), 'DEMO_INTENT_ALREADY_RECORDED');
    const before = await snapshot();
    const review = await assess(await verifyListing(approvedPlan.proposal), before);
    requireEvidence(review.confirmation === approvedPlan.confirmation &&
      review.confirmation === approval(approvedPlan.proposal), 'DEMO_BUY_APPROVAL_MISMATCH');
    const intent = { at: now(), requestId: randomUUID(), before, ...review };
    return dispatch('buy', intent, OPEN, review.order);
  }
  function filledBuy(order, intent, after, acknowledgedOrderId) {
    const asset = order?.asset;
    const executions = order?.positionExecutions;
    const execution = executions?.length === 1 ? executions[0] : null;
    const position = after.positions.find(row => row.positionId === execution?.positionId);
    if (!id(order?.orderId) || (acknowledgedOrderId && acknowledgedOrderId !== order.orderId) ||
      identityOf(order.portfolioId) !== after.identity || identityOf(order.accountId) !== after.accountId ||
      upper(order.action) !== 'OPEN' ||
      upper(order.transaction) !== 'BUY' || upper(order.status?.name) !== 'FILLED' ||
      upper(order.orderCurrency) !== 'USD' || order.requestedAmount !== intent.proposal.amountUsd ||
      asset?.instrumentId !== intent.proposal.instrumentId || asset.symbol !== intent.proposal.symbol ||
      upper(asset.settlementType) !== 'REAL' || asset.leverage !== 1 || upper(execution?.state) !== 'OPEN' ||
      after.positions.length !== 1 || after.pendingCount !== 0 ||
      !position || position.instrumentId !== asset.instrumentId || position.leverage !== 1 || position.isBuy !== true ||
      intent.before.positions.some(row => row.positionId === position.positionId) ||
      (position.orderId !== null && position.orderId !== order.orderId) ||
      position.units !== execution.remainingUnits || position.units !== execution.openingData?.units ||
      (intent.proposal.quantityType === 'WholeUnits' && !Number.isInteger(position.units)) ||
      position.investedUsd > intent.proposal.amountUsd) return null;
    return { orderId: order.orderId, status: order.status.name, position, after };
  }
  async function close(confirmation, { partialUnits } = {}) {
    requireEvidence(partialUnits == null, 'DEMO_PARTIAL_CLOSE_BLOCKED');
    requireEvidence(armed && writeVerified, 'DEMO_WRITE_PERMISSION_OR_ARMING_UNVERIFIED');
    requireEvidence(!await journal.read('close'), 'DEMO_INTENT_ALREADY_RECORDED');
    const buyProof = await journal.read('buy-proof');
    requireEvidence(buyProof, 'DEMO_BUY_NOT_CONFIRMED');
    const target = buyProof.position;
    requireEvidence(confirmation === closeConfirmation(buyProof), 'DEMO_CLOSE_APPROVAL_MISMATCH');
    const before = await snapshot();
    const current = before.positions.find(row => row.positionId === target.positionId);
    requireEvidence(samePortfolio(buyProof.after, before) && current?.units === target.units &&
      current.instrumentId === target.instrumentId && before.pendingCount === 0, 'DEMO_CLOSE_TARGET_CHANGED');
    const check = await registry.refresh({ instrumentIds: [target.instrumentId], currency: 'USD' });
    requireEvidence(check.status === 'AVAILABLE' && check.context?.environment === 'DEMO' && registry.inspect({
      instrumentId: target.instrumentId, operation: { action: 'CLOSE', currency: 'USD', partial: false }
    }).technicalEligibility === 'ALLOWED_CONFIGURATION', 'DEMO_CLOSE_NOT_ELIGIBLE');
    requireEvidence(fresh(before.at, clock()), 'DEMO_PORTFOLIO_STALE');
    const intent = { at: now(), requestId: randomUUID(), before, ...target };
    return dispatch('close', intent, CLOSE + target.positionId, { InstrumentID: target.instrumentId });
  }
  function closeConfirmation(proof) {
    return approval({ environment: 'DEMO', portfolioId: proof.after.identity, accountId: proof.after.accountId, action: 'CLOSE_FULL',
      positionId: proof.position.positionId, instrumentId: proof.position.instrumentId, units: proof.position.units });
  }
  async function reconcile() {
    const closeIntent = await journal.read('close');
    const side = closeIntent ? 'close' : 'buy';
    const intent = closeIntent || await journal.read('buy');
    if (!intent) return { state: 'NO_INTENT' };
    const existing = await journal.read(side + '-proof');
    if (existing) return outcome(side, existing);
    const acknowledgement = await journal.read(side + '-response');
    const after = await snapshot();
    requireEvidence(samePortfolio(intent.before, after), 'DEMO_RECONCILIATION_PORTFOLIO_MISMATCH');
    let proof = null;
    let lookup = null;
    if (side === 'buy') {
      lookup = await request('GET', ORDER_LOOKUP + '?referenceId=' + encodeURIComponent(intent.requestId));
      if (lookup.ok) proof = filledBuy(lookup.data, intent, after, acknowledgement?.orderId);
    } else {
      let orderId = acknowledgement?.orderId;
      if (!orderId) {
        lookup = await request('GET', ORDER_LOOKUP + '?referenceId=' + encodeURIComponent(intent.requestId));
        const order = lookup.data;
        if (lookup.ok && id(order?.orderId) && identityOf(order.portfolioId) === after.identity &&
          identityOf(order.accountId) === after.accountId &&
          upper(order.action) === 'CLOSE' && upper(order.transaction) === 'SELL' &&
          order.asset?.instrumentId === intent.instrumentId && order.positionsToClose?.length === 1 &&
          order.positionsToClose[0] === intent.positionId) orderId = order.orderId;
      }
      if (orderId) lookup = await request('GET', CLOSE_LOOKUP + orderId);
      const order = lookup.data;
      const position = order?.positions?.length === 1 ? order.positions[0] : null;
      if (orderId && lookup.ok && order?.orderID === orderId && order.statusID === 3 && position?.positionID === intent.positionId &&
        position.units === intent.units && Number.isFinite(Date.parse(position.occurred)) &&
        after.pendingCount === 0 && !after.positions.some(row => row.positionId === intent.positionId)) {
        proof = { orderId: order.orderID, status: order.statusID ?? null, positionId: intent.positionId,
          instrumentId: intent.instrumentId, closedUnits: position.units, occurred: position.occurred, after };
      }
    }
    if (!proof) return { state: 'RECONCILIATION_REQUIRED', side, intent, acknowledgement, after,
      lookupHttpStatus: lookup?.status ?? null,
      reason: 'EXACT_EXECUTION_NOT_PROVEN' };
    await journal.record(side + '-proof', { ...proof, at: now(), lookupHttpStatus: lookup.status,
      lookupRequestId: lookup.requestId, requestId: intent.requestId });
    return outcome(side, await journal.read(side + '-proof'));
  }
  function outcome(side, proof) {
    return { state: side === 'close' ? 'CLOSED_CONFIRMED' : 'OPEN_CONFIRMED', proof,
      ...(side === 'buy' ? { closeConfirmation: closeConfirmation(proof) } : {}) };
  }
  return { preflight, plan, buy, close, reconcile };
}

module.exports = { PREFIX, PNL, createDemoRehearsal };
