'use strict';

const { virtualFill } = require('./paper-shadow-execution');

const nonNegative = value => Number.isFinite(value) && value >= 0;
const positive = value => Number.isFinite(value) && value > 0;
const ageWithin = (at, now, maxAge) => now - Date.parse(at) >= 0 && now - Date.parse(at) <= maxAge;
const scopeFields = ['sector', 'zone', 'currency'];

function usdQuote(position, rate, now, maxAge) {
  if (!rate || rate.instrumentId !== position.instrumentId || !rate.source ||
      !ageWithin(rate.observedAt, now, maxAge) || !positive(rate.bid) || !positive(rate.ask) || rate.ask < rate.bid) return null;
  const { currency, unit, unitSource } = position;
  if (!unitSource || (unit !== currency && !(unit === 'GBX' && currency === 'GBP'))) return null;
  const fx = currency === 'USD' ? 1 :
    (rate.fxCurrency === currency && rate.fxSource && ageWithin(rate.fxAt, now, maxAge) ? rate.fxToUsd : null);
  if (!positive(fx)) return null;
  const scale = fx / (unit === 'GBX' ? 100 : 1);
  return { worldEquity: true, instrumentId: rate.instrumentId, bid: rate.bid * scale, ask: rate.ask * scale,
    mid: rate.bid * scale, date: rate.observedAt, source: rate.source, priceStatus: 'FRESH',
    ageMinutes: (now - Date.parse(rate.observedAt)) / 60000 };
}

function buyCapacity(paper, order, policy, quotes, now) {
  const held = Object.values(paper.positions || {});
  if (!held.every(row => nonNegative(row.currentValue) &&
    ageWithin(quotes?.[row.asset]?.date, now, policy.maxQuoteAgeMs) &&
    quotes[row.asset].priceStatus === 'FRESH')) return { reason: 'EXISTING_VALUATIONS_INCOMPLETE' };
  const equity = paper.cash + held.reduce((sum, row) => sum + row.currentValue, 0);
  const exposureEquity = equity - order.feeUsd - (order.askUsd - order.bidUsd) * order.units;
  const rooms = [
    ['CASH_AFTER_RESERVE_AND_COSTS', paper.cash - equity * policy.reservePct / 100 - order.feeUsd],
    ['PHASE_ORDER_LIMIT', policy.maxOrderUsd],
    ['INSTRUMENT_EXPOSURE_LIMIT', exposureEquity * policy.caps.instrument / 100]
  ];
  for (const field of scopeFields) {
    // Conservatively charge unknown legacy holdings to every applicable bucket.
    const exposure = held.reduce((sum, row) => !row.worldEquity?.[field] || row.worldEquity[field] === order[field]
      ? sum + row.currentValue : sum, 0);
    rooms.push([field.toUpperCase() + '_EXPOSURE_LIMIT', exposureEquity * policy.caps[field] / 100 - exposure]);
  }
  rooms.sort((left, right) => left[1] - right[1]);
  const [binding, room] = rooms[0];
  return { binding, capacityUsd: Math.max(0, room), rooms: Object.fromEntries(rooms) };
}

function runWorldEquityShadow({ mode, paper, report, policy, marketQuotes = {}, now = Date.now(), limit = 250, buyVeto } = {}) {
  const decisions = [];
  const fills = [];
  const marks = Object.create(null);
  if (!['PAPER', 'SHADOW'].includes(mode) || paper?.currency !== 'USD') return { paper, decisions, fills, marks };

  let ledger = structuredClone(paper);
  const log = ({ symbol, instrumentId, decision, reason, signalId, fill, details }) => {
    const row = { time: new Date(now).toISOString(), mode: 'SHADOW', source: 'WORLD_EQUITY',
      dataOrigin: report?.dataOrigin ?? null, instrumentId, signalId: signalId ?? null,
      status: fill?.ok ? 'SIMULATED' : decision === 'HOLD' ? 'NO_ACTION' : 'VETOED',
      proposed: { decision, asset: symbol, reason }, vetoReason: !fill?.ok && decision !== 'HOLD' ? reason : null,
      ruleCode: reason, execution: fill?.ok ? { ...fill } : null, details: details ?? null };
    decisions.push(row);
    if (fill?.ok) fills.push(fill);
  };

  const rates = new Map((report?.managedQuotes || []).map(rate => [rate.instrumentId, rate]));
  for (const position of Object.values(ledger.positions || {})) {
    const identity = position.worldEquity;
    if (!identity) continue;
    const rate = rates.get(identity.instrumentId);
    const quote = usdQuote(identity, rate, now, policy.maxQuoteAgeMs);
    const event = { symbol: position.asset, instrumentId: identity.instrumentId };
    if (!quote || Date.parse(quote.date) < Date.parse(identity.lastQuoteTime)) {
      log({ ...event, decision: 'HOLD', reason: rate?.reason || 'FRESH_MANAGED_USD_QUOTE_REQUIRED' });
      continue;
    }
    const managed = ledger.positions[position.asset];
    Object.assign(managed, { currentPrice: quote.bid, currentValue: position.units * quote.bid,
      unrealizedPnl: position.units * quote.bid - position.costBasis, peakPrice: Math.max(position.peakPrice, quote.bid) });
    managed.worldEquity.lastQuoteTime = quote.date;
    marks[position.asset] = quote;

    const change = 100 * (quote.bid / position.averageEntryPrice - 1);
    const reason = change <= -policy.stopLossPct ? 'SHADOW_STOP_LOSS' :
      change >= policy.takeProfitPct ? 'SHADOW_TAKE_PROFIT' : null;
    if (!reason) {
      log({ ...event, decision: 'HOLD', reason: 'EXIT_THRESHOLD_NOT_REACHED', details: { changePct: change, markedValueUsd: managed.currentValue } });
      continue;
    }
    const signalId = `world-exit:${identity.entryId}`;
    const filled = virtualFill(ledger, { asset: position.asset, side: 'SELL' }, quote, {
      now, orderId: signalId, feePct: policy.exitFeePct, slippageBps: 0, tradable: true
    });
    if (filled.result.ok) ledger = filled.paper;
    log({ ...event, decision: 'SELL', signalId, reason: filled.result.ok ? reason : filled.result.reason,
      fill: filled.result, details: { changePct: change, feeBasis: 'CONFIGURED_SHADOW_EXIT_FEE' } });
  }

  for (const assessment of report?.papers || []) {
    const event = { symbol: assessment.symbol, instrumentId: assessment.instrumentId };
    const order = assessment.shadowOrder;
    if (assessment.status !== 'PAPER_ELIGIBLE' || !order) {
      log({ ...event, decision: 'BUY', reason: 'BROKER_EVIDENCE_INCOMPLETE',
        details: { reasons: assessment.steps.filter(step => step.reason).map(step => step.reason) } });
      continue;
    }
    const analysis = report.analyses?.find(row => row.instrumentId === order.instrumentId && row.symbol === order.symbol);
    const candleTime = Date.parse(analysis?.latestCandleAt);
    const signalDay = Number.isFinite(candleTime) ? Math.floor(candleTime / 86400000) : null;
    const previousDay = ledger.worldEquityBuyDays?.[order.instrumentId];
    const signalId = `world-buy:${order.instrumentId}:${signalDay}`;
    const reject = (reason, details) => log({ ...event, decision: 'BUY', signalId, reason, details });
    if (signalDay !== null && previousDay != null && signalDay <= previousDay) {
      reject('SHADOW_SIGNAL_ALREADY_FILLED');
      continue;
    }
    if (fills.length || buyVeto) {
      reject(buyVeto || 'SHADOW_POSITION_CHANGE_ALREADY_FILLED');
      continue;
    }
    if (!order.taxonomySource || scopeFields.some(field => typeof order[field] !== 'string' || !order[field].trim())) {
      reject('SECTOR_ZONE_OR_CURRENCY_UNVERIFIED');
      continue;
    }
    if (!ageWithin(order.quoteTime, now, policy.maxQuoteAgeMs) || !positive(assessment.simulatedAmountUsd) ||
        !positive(order.units) || !positive(order.askUsd) || !positive(order.bidUsd) || order.bidUsd > order.askUsd ||
        !nonNegative(order.feeUsd) || !positive(order.minimumUsd) || !positive(order.maxUnits)) {
      reject('SHADOW_ORDER_EVIDENCE_STALE_OR_INVALID');
      continue;
    }
    if (!/^[A-Z0-9][A-Z0-9.:-]{0,31}$/.test(order.symbol) || ledger.positions?.[order.symbol] || Object.values(ledger.positions || {}).some(row =>
      row.worldEquity?.instrumentId === order.instrumentId) || Object.keys(ledger.positions || {}).length >= policy.maxPositions) {
      reject('ALREADY_HELD_OR_POSITION_LIMIT');
      continue;
    }
    const tech = analysis?.technical;
    const turnoverUsd = tech?.averageVolume20 * order.askUsd;
    if (analysis?.reason || !(analysis?.verifiedVolumeDays >= 20) || tech?.complete !== true || !ageWithin(analysis?.latestCandleAt, now, 7 * 86400000) ||
        !Number.isFinite(turnoverUsd) || turnoverUsd < policy.minAverageTurnoverUsd) {
      reject('LIQUIDITY_UNVERIFIED_OR_BELOW_MINIMUM', { turnoverUsd });
      continue;
    }
    if (!positive(tech.sma20) || !(tech.latestClose > tech.sma20 && tech.slope20PctPerCandle > 0)) {
      reject('SHADOW_ENTRY_TREND_NOT_CONFIRMED');
      continue;
    }
    const amount = order.units * order.askUsd;
    const capacity = buyCapacity(ledger, order, policy, { ...marketQuotes, ...marks }, now);
    if (capacity.reason || !nonNegative(capacity.capacityUsd) || amount > capacity.capacityUsd ||
        amount + 1e-8 < order.minimumUsd || Math.abs(amount - assessment.simulatedAmountUsd) > 1e-8 || order.units > order.maxUnits) {
      reject(capacity.reason || 'VERIFIED_SIZE_OUTSIDE_CURRENT_CAPACITY', { ...capacity, minimumUsd: order.minimumUsd, amount });
      continue;
    }
    const filled = virtualFill(ledger, { asset: order.symbol, side: 'BUY', units: order.units },
      { bid: order.bidUsd, ask: order.askUsd }, {
        now, orderId: signalId, feePct: 0, feeUsd: order.feeUsd, slippageBps: 0, tradable: true
      });
    if (filled.result.ok) {
      ledger = filled.paper;
      const position = ledger.positions[order.symbol];
      position.worldEquity = { instrumentId: order.instrumentId, exchangeId: order.exchangeId, sector: order.sector,
        zone: order.zone, currency: order.currency, unit: order.unit, unitSource: order.unitSource,
        entryId: signalId, lastQuoteTime: order.quoteTime };
      ledger.worldEquityBuyDays = { ...ledger.worldEquityBuyDays, [order.instrumentId]: signalDay };
      position.currentPrice = order.bidUsd;
      position.currentValue = order.units * order.bidUsd;
      position.unrealizedPnl = position.currentValue - position.costBasis;
      marks[order.symbol] = { worldEquity: true, instrumentId: order.instrumentId, mid: order.bidUsd, priceStatus: 'FRESH',
        date: order.quoteTime, ageMinutes: (now - Date.parse(order.quoteTime)) / 60000 };
    }
    log({ ...event, decision: 'BUY', signalId, reason: filled.result.ok ? 'VERIFIED_LIQUID_ORDINARY_EQUITY' : filled.result.reason,
      fill: filled.result, details: { ...capacity, turnoverUsd, feeBasis: 'VERIFIED_ENTRY_COST' } });
  }

  if (!decisions.length && report?.status !== 'CYCLE_COMPLETE') log({ decision: 'HOLD', reason: report?.status || 'NO_WORLD_EQUITY_REPORT' });
  if (!decisions.length) log({ decision: 'HOLD', reason: 'NO_WORLD_EQUITY_CANDIDATE' });
  ledger.decisions = [...decisions].reverse().concat(ledger.decisions || []).slice(0, limit);
  ledger.orders = (ledger.orders || []).slice(0, limit);
  ledger.closedTrades = (ledger.closedTrades || []).slice(0, limit);
  return { paper: ledger, decisions, fills, marks };
}

module.exports = { runWorldEquityShadow };
