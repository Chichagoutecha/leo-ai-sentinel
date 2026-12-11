"use strict";

function reportingNumber(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function readReportingNumber(row, keys) {
  for (const key of keys) {
    const value = reportingNumber(row?.[key]);
    if (value !== null) return value;
  }
  return null;
}

function round(value) {
  return Math.round(value * 1e6) / 1e6;
}

function positionTotals(positions) {
  const values = positions.filter((position) => position.marketValue !== null);
  const knownCosts = positions.filter((position) => position.cost !== null);
  const knownProfits = positions.filter((position) => position.profit !== null);
  const partialMarketValue = values.length
    ? round(values.reduce((sum, position) => sum + position.marketValue, 0))
    : null;
  const invested = knownCosts.length === positions.length
    ? round(knownCosts.reduce((sum, position) => sum + position.cost, 0))
    : null;
  const unrealizedProfit = knownProfits.length === positions.length
    ? round(knownProfits.reduce((sum, position) => sum + position.profit, 0))
    : null;
  return {
    invested,
    unrealizedProfit,
    marketValue: values.length === positions.length ? partialMarketValue ?? 0 : null,
    partialMarketValue: values.length < positions.length ? partialMarketValue : null,
    unvaluedAcquisitionCost: knownCosts.some((position) => position.marketValue === null)
      ? round(knownCosts.reduce((sum, position) => sum + (position.marketValue === null ? position.cost : 0), 0))
      : null,
    positionsCount: positions.length,
    valuedPositionsCount: values.length,
    knownProfitPositionsCount: knownProfits.length,
    returnPctOnInvested: invested > 0 && unrealizedProfit !== null
      ? round(unrealizedProfit / invested * 100)
      : null
  };
}

function groupPositions(positions, key) {
  const groups = new Map();
  for (const position of positions) {
    const label = position[key];
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(position);
  }
  return [...groups].map(([label, rows]) => ({
    ...positionTotals(rows),
    [key]: label,
    category: rows[0].category
  }));
}

function summarizeValuation({ positions, cash, cashComparable = true, source, observedAt }) {
  const normalized = positions.map((position) => {
    const cost = reportingNumber(position.amount);
    const profit = reportingNumber(position.profit);
    const marketValue = cost !== null && profit !== null ? round(cost + profit) : null;
    return { ...position, cost, profit, marketValue };
  });
  const totals = positionTotals(normalized);
  const cashValue = reportingNumber(cash);
  const equity = cashComparable && cashValue !== null && totals.marketValue !== null
    ? round(cashValue + totals.marketValue)
    : null;
  return {
    ...totals,
    status: equity !== null ? "COMPLETE" : totals.valuedPositionsCount > 0 ? "PARTIAL" : "UNAVAILABLE",
    cash: cashValue,
    equity,
    currency: "USD",
    source,
    observedAt,
    byAsset: groupPositions(normalized, "asset"),
    byCategory: groupPositions(normalized, "category")
  };
}

// A normalized statement must explicitly certify coverage. The inputs are
// already converted to one currency, and close events have transaction IDs.
function summarizeStatement(statement, scope) {
  const unavailable = {
    scope, status: "UNAVAILABLE", currency: null, startAt: null, endAt: null,
    deposits: null, withdrawals: null, fees: null, income: null, fxEffect: null,
    realizedPnl: null, netResult: null, timeWeightedReturnPct: null
  };
  if (statement?.scope !== scope || !/^[A-Z]{3}$/.test(statement.currency ?? "") ||
      (scope === "PERSONAL_COPY" && !statement.brokerCopyId)) return unavailable;

  const start = Date.parse(statement.startAt);
  const end = Date.parse(statement.endAt);
  if (!Number.isFinite(start) || !(end > start)) return unavailable;
  const rows = new Map();
  let flowRowsValid = true;
  let closeRowsValid = true;
  const transactions = Array.isArray(statement.transactions) ? statement.transactions : [];
  for (const transaction of transactions) {
    const type = transaction?.type;
    const flow = type === "deposit" || type === "withdrawal";
    if (!flow && type !== "close") continue;
    const id = String(transaction.id ?? "").trim();
    const time = Date.parse(transaction.at);
    const amount = reportingNumber(transaction.amount);
    if (Number.isFinite(time) && (time <= start || time > end)) continue;
    const row = { type, time, amount };
    const previous = rows.get(id);
    if (!id || !Number.isFinite(time) || amount === null || (flow && amount < 0) ||
        (previous && (previous.type !== type || previous.time !== time || previous.amount !== amount))) {
      if (flow || previous?.type === "deposit" || previous?.type === "withdrawal") flowRowsValid = false;
      if (!flow || previous?.type === "close") closeRowsValid = false;
      continue;
    }
    rows.set(id, row);
  }

  const sum = (type) => round([...rows.values()].reduce(
    (total, row) => total + (row.type === type ? row.amount : 0), 0
  ));
  const flowsComplete = Array.isArray(statement.transactions) && statement.flowsComplete === true && flowRowsValid;
  const deposits = flowsComplete ? sum("deposit") : null;
  const withdrawals = flowsComplete ? sum("withdrawal") : null;
  const initial = reportingNumber(statement.initialValue);
  const final = reportingNumber(statement.finalValue);
  const comparable = initial !== null && final !== null && flowsComplete;
  return {
    ...unavailable,
    status: comparable ? "RECONCILED" : "PARTIAL",
    currency: statement.currency,
    startAt: statement.startAt,
    endAt: statement.endAt,
    deposits,
    withdrawals,
    fees: reportingNumber(statement.fees),
    income: reportingNumber(statement.income),
    fxEffect: reportingNumber(statement.fxEffect),
    realizedPnl: Array.isArray(statement.transactions) && statement.closesComplete === true && closeRowsValid ? sum("close") : null,
    netResult: comparable ? round(final - initial - deposits + withdrawals) : null,
    timeWeightedReturnPct: comparable
      ? timeWeightedReturn(initial, final, rows, statement.valuesBeforeFlows)
      : null
  };
}

function timeWeightedReturn(initial, final, rows, valuesBeforeFlows) {
  const flows = new Map();
  for (const { time, amount, type } of rows.values()) {
    if (type !== "close" && amount !== 0) {
      const signedAmount = type === "deposit" ? amount : -amount;
      flows.set(time, (flows.get(time) ?? 0) + signedAmount);
    }
  }
  let previousValue = initial;
  let growth = 1;
  for (const time of [...flows.keys()].sort((a, b) => a - b)) {
    const before = reportingNumber(valuesBeforeFlows?.[new Date(time).toISOString()]);
    if (!(previousValue > 0) || before === null || before < 0) return null;
    growth *= before / previousValue;
    previousValue = before + flows.get(time);
  }
  return previousValue > 0 && final >= 0 ? round((growth * final / previousValue - 1) * 100) : null;
}

module.exports = { reportingNumber, readReportingNumber, summarizeValuation, summarizeStatement };
