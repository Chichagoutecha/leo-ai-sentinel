"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { readReportingNumber, summarizeValuation, summarizeStatement } = require("./performance-reporting");

const snapshot = (positions, cash = 100) => summarizeValuation({ positions, cash });
const position = (asset, amount, profit) => ({ asset, category: "EQUITY", amount, profit });
const start = "2026-01-01T10:00:00.000Z";
const depositAt = "2026-01-02T10:00:00.000Z";
const end = "2026-01-03T10:00:00.000Z";
const deposit = { id: "cash-1", at: depositAt, type: "deposit", amount: 100 };

function statement(overrides = {}) {
  return {
    scope: "AGENT", currency: "USD", startAt: start, endAt: end,
    flowsComplete: true, closesComplete: true, initialValue: 1000, finalValue: 1250,
    transactions: [deposit], valuesBeforeFlows: { [depositAt]: 1100 },
    ...overrides
  };
}

test("missing and partial valuations exclude acquisition cost from performance", () => {
  const report = snapshot([position("AAA", 50, null), position("AAA", 20, 2)]);
  assert.equal(report.status, "PARTIAL");
  assert.equal(report.equity, null);
  assert.equal(report.marketValue, null);
  assert.equal(report.partialMarketValue, 22);
  assert.equal(report.unvaluedAcquisitionCost, 50);
  assert.equal(report.invested, 70);
  assert.equal(report.byAsset[0].valuedPositionsCount, 1);
  assert.equal(report.byAsset[0].unrealizedProfit, null);
  assert.equal(snapshot([position("AAA", 50, null)]).status, "UNAVAILABLE");
  assert.equal(snapshot([], null).equity, null);
});

test("broker P&L zero is distinct from blank and null aliases", () => {
  assert.equal(readReportingNumber({ profit: null, netProfit: "0" }, ["profit", "netProfit"]), 0);
  assert.equal(readReportingNumber({ profit: " ", netProfit: false }, ["profit", "netProfit"]), null);
  assert.equal(snapshot([position("AAA", 50, 0)]).equity, 150);
  assert.equal(snapshot([position("AAA", 50, 0)]).unrealizedProfit, 0);
});

test("net gain excludes deposits, and TWR requires a mark before the external flow", () => {
  const report = summarizeStatement(statement({ fees: 12, income: 5 }), "AGENT");
  assert.equal(report.netResult, 150);
  assert.equal(report.timeWeightedReturnPct, 14.583333);
  const missingMark = summarizeStatement(statement({ valuesBeforeFlows: {} }), "AGENT");
  assert.equal(missingMark.netResult, 150);
  assert.equal(missingMark.timeWeightedReturnPct, null);
  assert.equal(summarizeStatement(statement({ flowsComplete: false }), "AGENT").netResult, null);
});

test("duplicate transaction IDs are counted once and conflicting rows withhold the result", () => {
  const repeated = summarizeStatement(statement({ transactions: [deposit, { ...deposit }] }), "AGENT");
  assert.equal(repeated.deposits, 100);
  const conflicting = summarizeStatement(statement({
    transactions: [deposit, { ...deposit, amount: 200 }]
  }), "AGENT");
  assert.equal(conflicting.deposits, null);
  assert.equal(conflicting.netResult, null);
});

test("partial closes on the same position use separate execution IDs", () => {
  const first = { id: "close-1", positionId: "pos-1", at: depositAt, type: "close", amount: -4 };
  const last = { ...first, id: "close-2", at: end, amount: 10 };
  const report = summarizeStatement(statement({ transactions: [deposit, first, last, first] }), "AGENT");
  assert.equal(report.realizedPnl, 6);
  assert.equal(report.netResult, 150);
  const missingPnl = summarizeStatement(statement({
    transactions: [deposit, first, { ...last, amount: null }]
  }), "AGENT");
  assert.equal(missingPnl.realizedPnl, null);
  assert.equal(missingPnl.netResult, 150);
});

test("a missing or unlinked personal statement cannot inherit agent results", () => {
  const absent = summarizeStatement(undefined, "PERSONAL_COPY");
  assert.equal(absent.status, "UNAVAILABLE");
  assert.equal(absent.netResult, null);
  assert.equal(summarizeStatement(statement(), "PERSONAL_COPY").status, "UNAVAILABLE");
  assert.equal(summarizeStatement(statement({ scope: "PERSONAL_COPY" }), "PERSONAL_COPY").status, "UNAVAILABLE");
});

test("the live reporting path withholds the account return after losing position coverage", () => {
  const leo = require("./index");
  const market = { ratesByAsset: { SPY: { mid: 100 } } };
  const makeSummary = (profit) => leo.extractPortfolioSummary({
    fetchedAt: start,
    data: { clientPortfolio: { credit: 100, positions: [{ instrumentID: leo.WATCHLIST.SPY, amount: 50, profit }] } }
  });
  const marked = leo.buildLivePerformanceReport(makeSummary(0), market);
  assert.equal(marked.performance.currentEquity, 150);
  assert.equal(marked.performance.accountReturnPct, 0);
  assert.equal(marked.performance.netResult, null);
  const missing = leo.buildLivePerformanceReport(makeSummary(null), market);
  assert.equal(missing.performance.currentEquity, null);
  assert.equal(missing.performance.accountReturnPct, null);
  assert.equal(missing.performance.excessReturnPct, null);
  assert.equal(missing.attribution.totalUnrealizedProfit, null);
  assert.equal(missing.statementAccounting.personalCopy.status, "UNAVAILABLE");
  assert.equal(makeSummary(null).totalTrackedValue, 150);
});
