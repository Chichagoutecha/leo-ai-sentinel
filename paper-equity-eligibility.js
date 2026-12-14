'use strict';

const money = value => Number.isFinite(value) && value >= 0;
const positive = value => money(value) && value > 0;
const MAX_PAPER_SPREAD_BPS = 70;
const fresh = (at, now, maxAgeMs) => {
  const age = now - Date.parse(at);
  return age >= 0 && age <= maxAgeMs;
};
const floorCents = amount => Math.floor(amount * 100 + 1e-8) / 100;
const ceilCents = amount => Math.ceil(amount * 100 - 1e-8) / 100;

function assessPaperEquity({
  mode, listing, exact, watchlist = {}, allowedAssets = [], excludedAssets = [],
  quote, eligibility, verifyAmount, portfolio, constraints, security, precision, costs,
  now = Date.now(), maxAgeMs = 30 * 60000, dataOrigin
} = {}) {
  const steps = [];
  const step = (name, reason, evidence = {}) => steps.push({
    step: name, status: reason ? 'BLOCKED' : 'PASSED', reason, evidence
  });
  const result = () => ({
    policy: 'ELIGIBLE_EQUITIES', dataOrigin, symbol: listing?.symbol ?? null,
    instrumentId: listing?.instrumentId ?? null, venue: listing?.venue ?? null,
    status: steps.some(row => row.status === 'BLOCKED') ? 'BLOCKED' : 'PAPER_ELIGIBLE',
    simulatedAmountUsd: null, steps, executionAttempted: false
  });
  step('mode', ['PAPER', 'SHADOW'].includes(mode) ? null : 'PAPER_MODE_REQUIRED');
  if (steps[0].reason) return result();

  const { symbol, instrumentId, exchangeId } = listing || {};
  const identity = Number.isSafeInteger(instrumentId) && instrumentId > 0 && symbol &&
    exact?.symbol === symbol && exact?.instrumentId === instrumentId && exact?.exchangeId === exchangeId;
  step('listing', identity ? null : (exact?.reason || 'EXACT_ETORO_LISTING_UNVERIFIED'),
    { symbol, instrumentId, exchangeId, source: exact?.source, observedAt: exact?.observedAt });
  const isOutsideLists = !Object.hasOwn(watchlist, symbol) && !Object.values(watchlist).includes(instrumentId) && !allowedAssets.includes(symbol);
  step('outside_lists', !isOutsideLists ? 'ALREADY_IN_WATCHLIST_OR_TRADE_ALLOWLIST' :
    excludedAssets.includes(symbol) ? 'EXPLICIT_TRADE_EXCLUSION' : null,
    { outsideBothLists: isOutsideLists });
  step('security_type', listing?.category === 'ETF' ? 'ETF_SEPARATE' :
    listing?.category === 'STOCK' && security?.instrumentId === instrumentId &&
    security?.type === 'ORDINARY_SHARE' && security?.source ? null : 'ORDINARY_SHARE_UNVERIFIED',
    { catalogType: listing?.category, security });

  const configuration = eligibility?.configuration;
  const long = (configuration?.leverageConfigs || []).filter(row =>
    String(row.settlementType).toUpperCase() === 'REAL' && String(row.direction).toUpperCase() === 'LONG');
  const contract = long.length === 1 ? long[0] : null;
  const eligible = eligibility?.identification === 'IDENTIFIED' && eligibility?.currency === 'USD' &&
    eligibility?.technicalEligibility === 'CONFIGURATION_AVAILABLE_NOT_EVALUATED' &&
    fresh(eligibility.fetchedAt, now, maxAgeMs);
  const scope = portfolio?.agentScoped === true &&
    eligibility?.context?.identityVerification === 'VERIFIED' &&
    eligibility?.context?.portfolioId && eligibility.context.portfolioId === portfolio?.portfolioId;
  const eligibilityFailure = ['FORBIDDEN', 'UNAUTHORIZED', 'RATE_LIMITED'].includes(eligibility?.technicalEligibility)
    ? 'BROKER_ELIGIBILITY_' + eligibility.technicalEligibility
    : eligibility?.reasons?.[0] || eligibility?.technicalEligibility || 'BROKER_ELIGIBILITY_UNAVAILABLE';
  step('eligible_agent_long_underlying_x1', !eligible ? eligibilityFailure : !scope ? 'ELIGIBILITY_NOT_BOUND_TO_AGENT_PORTFOLIO' :
    configuration.allowOpenPosition !== true ? 'OPEN_POSITION_PERMISSION_UNVERIFIED_OR_DENIED' :
    !contract || contract.isPotential !== false || !contract.leverageValues?.includes(1) ?
      'REAL_LONG_X1_NOT_CONFIRMED' : null,
    { responseStatus: eligibility?.technicalEligibility, httpStatus: eligibility?.httpStatus, source: eligibility?.source,
      fetchedAt: eligibility?.fetchedAt, accountBound: Boolean(scope), settlement: contract?.settlementType, direction: contract?.direction, leverage: contract?.leverageValues });

  const priced = quote?.instrumentId === instrumentId && positive(quote?.bid) &&
    positive(quote?.ask) && quote.ask >= quote.bid && fresh(quote?.observedAt, now, maxAgeMs) && quote.source;
  step('price', priced ? null : 'FRESH_EXACT_ETORO_BID_ASK_REQUIRED', { quote });
  const spreadBps = priced ? (quote.ask - quote.bid) / (quote.ask / 2 + quote.bid / 2) * 10000 : null;
  step('quote_spread', spreadBps === null ? 'SPREAD_UNVERIFIED' :
    spreadBps > MAX_PAPER_SPREAD_BPS ? 'WIDE_SPREAD' : null,
    { spreadBps, maxSpreadBps: MAX_PAPER_SPREAD_BPS });
  const unit = quote?.unit;
  const currency = quote?.currency;
  const unitKnown = Boolean(quote?.unitSource) && /^[A-Z]{3}$/.test(currency || '') &&
    (unit === currency && currency !== 'GBX' || unit === 'GBX' && currency === 'GBP');
  const fx = currency === 'USD' ? 1 :
    (quote?.fxCurrency === currency && quote?.fxSource && fresh(quote.fxAt, now, maxAgeMs) && positive(quote.fxToUsd) ? quote.fxToUsd : null);
  const priceUsd = priced && unitKnown && positive(fx) ? quote.ask * fx / (unit === 'GBX' ? 100 : 1) : null;
  step('currency_and_quote_unit', !unitKnown ? 'QUOTE_CURRENCY_OR_UNIT_UNVERIFIED' :
    !positive(fx) ? 'FRESH_FX_TO_USD_REQUIRED' : null, { currency, unit, fxToUsd: fx, askUsd: priceUsd, unitSource: quote?.unitSource });

  const brokerMinimumUsd = eligible && money(contract?.minPositionAmount) && money(configuration?.minPositionExposure)
    ? Math.max(contract.minPositionAmount, configuration.minPositionExposure) : null;
  const minimumUsd = brokerMinimumUsd !== null && positive(constraints?.minOrderUsd)
    ? ceilCents(Math.max(brokerMinimumUsd, constraints.minOrderUsd)) : null;
  step('minimum', minimumUsd === null ? 'BROKER_OR_POLICY_MINIMUM_UNVERIFIED' : null,
    { brokerMinimumUsd, policyMinimumUsd: constraints?.minOrderUsd, minimumUsd, currency: 'USD' });

  const precisionKnown = precision?.instrumentId === instrumentId && precision?.source &&
    positive(precision?.amountStepUsd) && precision.amountStepUsd >= 0.01 &&
    Math.abs(precision.amountStepUsd * 100 - Math.round(precision.amountStepUsd * 100)) < 1e-8 &&
    positive(precision?.unitStep) && positive(configuration?.maxUnitsPerOrder);
  const preciseMinimum = precisionKnown && minimumUsd !== null && positive(priceUsd)
    ? ceilCents(Math.ceil((Math.max(minimumUsd, precision.unitStep * priceUsd) - 1e-9) / precision.amountStepUsd) * precision.amountStepUsd) : null;
  step('precision', precisionKnown ? null : 'AMOUNT_OR_UNIT_INCREMENT_UNVERIFIED',
    { precision, maxUnitsPerOrder: configuration?.maxUnitsPerOrder, roundedMinimumUsd: preciseMinimum });

  const costsKnown = costs?.instrumentId === instrumentId && costs?.currency === 'USD' &&
    costs?.amountUsd === preciseMinimum && positive(preciseMinimum) && money(costs?.totalUsd) &&
    costs?.coverage === 'COMPLETE' && costs?.portfolioId && costs.portfolioId === portfolio?.portfolioId &&
    costs?.source && fresh(costs.at, now, maxAgeMs);
  step('costs', costsKnown ? null : 'ACCOUNT_BOUND_COSTS_UNVERIFIED',
    { costs, bidAskSpreadUsdPerShare: positive(priceUsd) ? (quote.ask - quote.bid) * priceUsd / quote.ask : null });

  const cashKnown = portfolio?.agentScoped === true && portfolio?.currency === 'USD' && portfolio?.source &&
    fresh(portfolio.at, now, maxAgeMs) && money(portfolio.availableCashUsd) && money(constraints?.reserveUsd) &&
    money(constraints?.paperSpendableCashUsd);
  step('cash_and_reserve', cashKnown ? null : 'FRESH_AGENT_OR_PAPER_CASH_UNVERIFIED',
    { cashUsd: portfolio?.availableCashUsd, reserveUsd: constraints?.reserveUsd,
      paperSpendableCashUsd: constraints?.paperSpendableCashUsd, source: portfolio?.source, at: portfolio?.at });
  const exposureKnown = portfolio?.exposureComplete === true &&
    money(constraints?.instrumentRoomUsd) && money(constraints?.categoryRoomUsd) && money(constraints?.bucketRoomUsd);
  step('exposure_and_risk', !exposureKnown ? 'EXPOSURE_COVERAGE_INCOMPLETE' : constraints?.riskVeto ||
    (constraints?.riskChecked === true ? null : 'RISK_CONTROLS_UNVERIFIED'),
    { coverage: portfolio?.exposureComplete === true, coverageStatus: portfolio?.exposureStatus,
      pendingStatus: portfolio?.pendingStatus, instrumentRoomUsd: constraints?.instrumentRoomUsd,
      categoryRoomUsd: constraints?.categoryRoomUsd, bucketRoomUsd: constraints?.bucketRoomUsd });

  const rooms = [
    ['PHASE_ORDER_CAP', constraints?.phaseCapUsd], ['PAPER_ORDER_CAP', constraints?.maxOrderUsd],
    ['AGENT_CASH_AFTER_RESERVE_AND_COSTS', cashKnown && costsKnown ? Math.max(0, portfolio.availableCashUsd - constraints.reserveUsd - costs.totalUsd) : null],
    ['PAPER_CASH_AFTER_RESERVE_AND_COSTS', costsKnown && money(constraints?.paperSpendableCashUsd) ? Math.max(0, constraints.paperSpendableCashUsd - costs.totalUsd) : null],
    ['INSTRUMENT_EXPOSURE_CAP', constraints?.instrumentRoomUsd], ['CATEGORY_EXPOSURE_CAP', constraints?.categoryRoomUsd],
    ['BUCKET_EXPOSURE_CAP', constraints?.bucketRoomUsd],
    ['BROKER_UNIT_LIMIT', positive(priceUsd) && positive(configuration?.maxUnitsPerOrder) ? priceUsd * configuration.maxUnitsPerOrder : null]
  ];
  const knownRooms = rooms.filter(([, value]) => money(value)).sort((a, b) => a[1] - b[1]);
  const [bindingConstraint, room] = knownRooms[0] || [null, null];
  const capacityUsd = room === null ? null : floorCents(room);
  const requiredUsd = preciseMinimum ?? minimumUsd;
  step('size_without_manual_target', requiredUsd !== null && capacityUsd !== null && requiredUsd > capacityUsd ?
    'MINIMUM_EXCEEDS_CAPACITY' : !positive(requiredUsd) || knownRooms.length !== rooms.length ||
    !cashKnown || !costsKnown || !exposureKnown ? 'FULL_CAPACITY_UNVERIFIED' : null,
    { minimumUsd: requiredUsd, capacityUsd, bindingConstraint, capacityIsUpperBound: knownRooms.length !== rooms.length });

  if (steps.some(row => row.reason)) return result();
  const units = Math.floor(preciseMinimum / priceUsd / precision.unitStep + 1e-9) * precision.unitStep;
  step('exposure_after_unit_rounding', units * priceUsd + 1e-8 >= configuration.minPositionExposure ?
    null : 'ROUNDED_UNITS_BELOW_MINIMUM_EXPOSURE', { units, estimatedExposureUsd: units * priceUsd });
  const operation = { action: 'OPEN', currency: 'USD', settlementType: contract.settlementType,
    direction: contract.direction, leverage: 1, orderType: 'MARKET', amount: preciseMinimum, units };
  const finalCheck = verifyAmount?.(operation);
  step('broker_amount_recheck', finalCheck === 'ALLOWED_CONFIGURATION' ? null :
    finalCheck || 'BROKER_AMOUNT_RECHECK_UNAVAILABLE', { operation });
  const evaluated = result();
  if (evaluated.status === 'PAPER_ELIGIBLE') {
    evaluated.simulatedAmountUsd = preciseMinimum;
    evaluated.shadowOrder = {
      instrumentId, exchangeId, symbol, currency, unit, unitSource: quote.unitSource, quoteTime: quote.observedAt,
      units, askUsd: priceUsd, bidUsd: quote.bid * fx / (unit === 'GBX' ? 100 : 1),
      feeUsd: costs.totalUsd, minimumUsd, maxUnits: configuration.maxUnitsPerOrder,
      sector: security.sector, zone: security.zone, taxonomySource: security.taxonomySource
    };
  }
  return evaluated;
}

module.exports = { assessPaperEquity };
