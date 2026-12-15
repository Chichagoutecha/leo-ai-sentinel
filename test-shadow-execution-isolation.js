'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.TRADING_MODE = 'SHADOW';
process.env.PAPER_PERFORMANCE_MODE = 'advisory';
process.env.PAPER_SEED_FROM_REAL = 'false';
delete process.env.LIVE_EXECUTION_ARMED;
delete process.env.LIVE_BUY_CONFIRMATION;

const app = require('./index');

test('SHADOW uses the virtual executor and never calls the broker fetch path', async () => {
  const originalFetch = global.fetch;
  let fetchCalls = 0;
  global.fetch = async () => { fetchCalls++; throw new Error('Unexpected broker/provider call'); };
  try {
    const fresh = {
      mid: 100, bid: 99.99, ask: 100.01, ageMinutes: 0,
      priceStatus: 'FRESH', eligibleForTrade: true, source: 'TEST_FIXTURE',
      date: new Date().toISOString()
    };
    const marketData = { normalized: { ratesByAsset: { SPY: fresh, BTC: fresh }, provider: 'TEST_FIXTURE' } };
    app.ensurePaperPortfolio({ availableCash: 100, aggregatedPositions: [] }, marketData.normalized);
    const callsBefore = fetchCalls;
    const result = await app.executeBuy('SPY', 10, marketData);
    assert.equal(result.simulated, true);
    assert.equal(result.mode, 'PAPER');
    assert.equal(fetchCalls, callsBefore);

    const staleSellMarket = { normalized: { ratesByAsset: { SPY: { ...fresh, priceStatus: 'STALE', eligibleForTrade: false, ageMinutes: 120 } } } };
    const staleSell = app.executePaperSell('SPY', staleSellMarket);
    assert.equal(staleSell.skipped, true);
    assert.equal(staleSell.executionAttempted, false);
    assert.equal(fetchCalls, callsBefore);

    const staleMarket = { normalized: { ratesByAsset: { BTC: { ...fresh, priceStatus: 'STALE', eligibleForTrade: false, ageMinutes: 120 } } } };
    const staleResult = app.executePaperBuy('BTC', 10, staleMarket);
    assert.equal(staleResult.skipped, true);
    assert.equal(staleResult.executionAttempted, false);
    assert.equal(fetchCalls, callsBefore);
  } finally {
    global.fetch = originalFetch;
  }
});

test('manual virtual cash flows are idempotent and stay inside the paper ledger', () => {
  const first = app.recordPaperCashFlow({ type: 'DEPOSIT', amount: 25, idempotencyKey: 'test-flow-0001' });
  assert.equal(first.ok, true);
  assert.equal(first.executionAttempted, false);
  const duplicate = app.recordPaperCashFlow({ type: 'DEPOSIT', amount: 25, idempotencyKey: 'test-flow-0001' });
  assert.equal(duplicate.duplicate, true);
  const rejected = app.recordPaperCashFlow({ type: 'WITHDRAWAL', amount: 100000, idempotencyKey: 'test-flow-0002' });
  assert.equal(rejected.status, 'INSUFFICIENT_PAPER_CASH');
  const scorecard = app.calculatePaperPerformance().shadowScorecard;
  assert.equal(scorecard.virtualOnly, true);
  assert.notEqual(scorecard.return.flowAdjusted.returnPct, null);
});

test('shadow decision ledger retains veto reasons without an execution attempt', () => {
  const row = app.recordPaperDecision({
    proposedDecision: { decision: 'BUY', asset: 'FAKE123', amount_usd: 10, confidence: 80, risk_check: 'passed', reason: 'Unlisted candidate' },
    control: { approved: false, reason: 'Fresh price required', finalDecision: { decision: 'HOLD', asset: 'NONE', amount_usd: 0, confidence: 0, risk_check: 'failed', reason: 'Fresh price required' } },
    execution: { skipped: true, executionAttempted: false, reason: 'No execution' }
  });
  assert.equal(row.status, 'VETOED');
  assert.equal(row.proposed.asset, 'FAKE123');
  assert.equal(row.proposed.decision, 'BUY');
  assert.equal(row.vetoReason, 'Fresh price required');
  assert.equal(row.execution, null);
});

test('SHADOW signal opens, marks and closes once across a state reload', async (t) => {
  const started = Date.parse('2026-12-10T15:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: started });
  const network = t.mock.method(global, 'fetch', async () => { throw new Error('Unexpected external call'); });
  app.runtimeState.paperPortfolio = null;
  app.runtimeState.executionHistory = [];
  const quotes = (mid) => ({ ratesByAsset: { SPY: {
    mid, bid: mid - 0.01, ask: mid + 0.01, ageMinutes: 0,
    priceStatus: 'FRESH', eligibleForTrade: true,
    source: 'SIMULATED', date: new Date().toISOString()
  } } });
  const buy = { decision: 'BUY', asset: 'SPY', confidence: 98, amount_usd: 10, risk_check: 'passed' };
  const sell = { ...buy, decision: 'SELL', amount_usd: 0 };
  const agents = {
    healthAgent: { circuitBreakerOpen: false },
    dataIntegrityAgent: { comparisons: { SPY: { status: 'CONSENSUS', executionSafe: true } } },
    riskSellIntelligenceAgent: { enabled: true, globalRisk: {}, assets: {} }
  };
  const evaluate = (engine, decision, normalized) => engine.riskController(
    decision, engine.paperPortfolioResponse(), { normalized }, {}, agents
  );
  const initialQuote = quotes(100);
  app.ensurePaperPortfolio({ availableCash: 200, aggregatedPositions: [] }, initialQuote);
  const control = evaluate(app, buy, initialQuote);
  assert.equal(control.approved, true, control.reason);
  const opened = await app.executeControlledDecision(control, { normalized: initialQuote });
  assert.equal(opened.simulated, true);
  assert.equal(opened.executionAttempted, false);

  const saved = JSON.stringify(app.buildPersistentState({ compact: true }));
  delete require.cache[require.resolve('./index')];
  const restarted = require('./index');
  assert.equal(restarted.applyPersistentState(JSON.parse(saved)), true);
  t.mock.timers.tick(3 * 60 * 60 * 1000);
  const laterQuote = quotes(110);
  const duplicate = evaluate(restarted, buy, laterQuote);
  assert.equal(duplicate.code, 'EXISTING_POSITION');
  await restarted.executeControlledDecision(duplicate, { normalized: laterQuote });

  const marked = restarted.markPaperPortfolio(laterQuote);
  assert.ok(Math.abs(marked.positions.SPY.currentValue - opened.units * 110) < 1e-8);
  assert.equal(marked.snapshots.at(-1).valuationComplete, true);
  agents.riskSellIntelligenceAgent.assets.SPY = {
    recommendation: 'HOLD_REVIEW', independentBearishFamilies: ['TRAILING']
  };
  assert.equal(evaluate(restarted, sell, laterQuote).code, 'RISK_SELL_VETO');
  agents.riskSellIntelligenceAgent.assets.SPY = {
    recommendation: 'SELL_CANDIDATE', independentBearishFamilies: ['TRAILING', 'TECHNICAL']
  };
  const exit = evaluate(restarted, sell, laterQuote);
  assert.equal(exit.approved, true, exit.reason);
  const closed = await restarted.executeControlledDecision(exit, { normalized: laterQuote });
  assert.equal(closed.simulated, true);
  assert.equal(closed.executionAttempted, false);
  assert.equal(restarted.runtimeState.paperPortfolio.positions.SPY, undefined);
  const repeatedExit = await restarted.executeControlledDecision(evaluate(restarted, sell, laterQuote), { normalized: laterQuote });
  assert.equal(repeatedExit.executionAttempted, false);
  assert.equal(restarted.runtimeState.paperPortfolio.orders.length, 2);
  assert.equal(restarted.runtimeState.paperPortfolio.closedTrades.length, 1);
  assert.equal(network.mock.callCount(), 0);
});
