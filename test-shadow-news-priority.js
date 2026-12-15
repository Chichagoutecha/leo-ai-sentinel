'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const news = require('./shadow-news-priority');

const source = fs.readFileSync(require.resolve('./index'), 'utf8');
const instruments = { ORCL: 1135, AMD: 1832, MSFT: 8757, NVDA: 8760 };
const preferred = ['ORCL', 'AMD', 'MSFT'].map(asset => ({ asset, eligibleForTrade: true }));
const hours = count => count * 3_600_000;

function article(title, url, publishedAt, fields = {}) {
  return { title, url, publishedAt, source: new URL(url).hostname, ...fields };
}

function snapshot(generatedAt, articles, nextEarnings = null) {
  return { generatedAt, newsAgent: { healthy: true, articles }, fundamentalAgent: { metadata: { nextEarnings } } };
}

function replayContext(state, time, snapshots, quoteOverrides = {}) {
  const quoteChecks = Object.fromEntries(Object.keys(instruments).map(asset => [asset, { ok: true, asOfMs: Date.parse(time) }]));
  return news.plan({
    now: Date.parse(time), state, instruments, held: ['NVDA'], snapshots,
    quoteChecks: { ...quoteChecks, ...quoteOverrides }, baseline: ['ORCL', 'AMD', 'MSFT'],
    maxSnapshotAgeMs: hours(24)
  });
}

test('replays the baseline and event filter on six point-in-time synthetic cycles', t => {
  const schedule = article('Oracle to report second quarter financial results December 17, 2026',
    'https://investor.oracle.com/events/earnings', '2026-12-16T13:00:00Z');
  const results = article('Oracle reports second quarter financial results',
    'https://investor.oracle.com/press/results?utm_source=feed', '2026-12-17T14:30:00Z');
  const duplicate = article('Oracle reports second quarter financial results',
    'https://wire.example/releases/oracle', '2026-12-17T14:35:00Z');
  const alert = article('NVIDIA discloses an export restriction', 'https://investor.nvidia.com/releases/restriction',
    '2026-12-18T13:30:00Z', { riskFlags: ['REGULATORY'] });
  const unrelated = article('AMD raises revenue guidance', 'https://ir.amd.com/releases/guidance',
    '2026-12-18T13:50:00Z', { summary: 'Guidance increased to $7 billion.' });
  const stale = article('Microsoft lowers revenue guidance', 'https://www.microsoft.com/invest/releases/guidance',
    '2026-12-18T15:40:00Z');
  const future = article('Microsoft reports full-year earnings', 'https://www.microsoft.com/invest/releases/earnings',
    '2026-12-20T15:00:00Z');

  const start = source.indexOf('function chooseIntelligenceAssets(');
  const end = source.indexOf('async function buildIntelligenceAnalysisReport(', start);
  const baseline = { WATCHLIST: instruments, CRYPTO_ASSETS: new Set(), INTELLIGENCE_MAX_ASSETS_PER_SCAN: 3 };
  vm.createContext(baseline);
  vm.runInContext(source.slice(start, end), baseline);
  assert.deepEqual(Array.from(baseline.chooseIntelligenceAssets({ uniqueOpenAssets: ['NVDA'] }, {}, preferred)),
    ['ORCL', 'AMD', 'MSFT']);

  const frames = [
    { time: '2026-12-16T15:00:00Z', assets: { ORCL: [schedule] }, calendar: { date: '2026-12-17' }, expected: [] },
    { time: '2026-12-17T15:00:00Z', assets: { ORCL: [duplicate, results, schedule] }, expected: ['ORCL'] },
    { time: '2026-12-17T17:00:00Z', assets: { ORCL: [{ ...results, url: results.url + '&ref=again' }, duplicate] }, expected: [] },
    { time: '2026-12-18T15:00:00Z', assets: { AMD: [unrelated], NVDA: [alert] }, expected: ['NVDA', 'AMD'] },
    { time: '2026-12-18T16:00:00Z', assets: { MSFT: [stale] }, quotes: { MSFT: { ok: false, reason: 'STALE' } }, expected: [] },
    { time: '2026-12-19T15:00:00Z', assets: { MSFT: [future] }, unavailable: true, expected: [] }
  ];
  let state = news.compactState();
  let baselineCalls = 0;
  let filteredCalls = 0;
  for (const [index, frame] of frames.entries()) {
    const snapshots = frame.unavailable ? { ORCL: { generatedAt: frame.time,
      newsAgent: { healthy: false, failures: ['FIXTURE_OUTAGE'], articles: [] } } } :
      Object.fromEntries(Object.entries(instruments).map(([asset]) => [
        asset, snapshot(frame.time, frame.assets[asset] || [], asset === 'ORCL' ? frame.calendar : null)
      ]));
    // The future publication is present in the fixture but cannot have been
    // observed at this checkpoint, even if a feed supplies it prematurely.
    if (frame.unavailable) snapshots.MSFT = { generatedAt: frame.time,
      newsAgent: { healthy: false, failures: ['FIXTURE_OUTAGE'], articles: frame.assets.MSFT } };
    const plan = replayContext(state, frame.time, snapshots, frame.quotes);
    const chosen = plan.dossiers.map(item => item.asset);
    assert.deepEqual(chosen, frame.expected);
    if (index === 0) assert.equal(plan.agenda[0].status, 'SCHEDULED');
    if (index === 1) assert.equal(plan.agenda.length, 0);
    if (index === 2) assert.equal(plan.deferred[0].reason, 'ALREADY_REVIEWED');
    if (index === 3) assert.equal(plan.dossiers[0].held, true);
    if (index === 4) assert.equal(plan.deferred[0].reason, 'STALE');
    if (index === 5) assert.equal(plan.status, 'INSUFFICIENT_DATA');
    baselineCalls += plan.baselineCallsEstimated;
    filteredCalls += Number(chosen.length > 0);
    state = JSON.parse(JSON.stringify(news.reserve(plan.state, plan.dossiers, Date.parse(frame.time))));
    t.diagnostic(JSON.stringify({ replay: index + 1, baseline: plan.baselineAssets, chosen, status: plan.status }));
  }
  assert.equal(baselineCalls, 6);
  assert.equal(filteredCalls, 2);
});

test('coverage rotates within quota and a materially revised release becomes eligible again', () => {
  const held = ['NVDA', 'ORCL', 'AMD'];
  const settings = { held, preferred: ['MSFT'], universe: Object.keys(instruments), limit: 3 };
  const cycles = [0, 1, 2].map(cursor => news.chooseCoverage({ ...settings, cursor }));
  assert.ok(cycles.every(items => items.length === 3 && items.includes('MSFT')));
  assert.deepEqual([...new Set(cycles.flat())].sort(), [...Object.keys(instruments)].sort());

  const time = '2026-12-18T15:00:00Z';
  const event = article('AMD lowers revenue guidance', 'https://ir.amd.com/releases/guidance',
    '2026-12-18T14:00:00Z', { summary: 'Revenue guidance is now $7 billion.' });
  const original = replayContext({}, time, { AMD: snapshot(time, [event]) });
  const state = news.reserve(original.state, original.dossiers, Date.parse(time));
  const amended = { ...event, summary: 'Revenue guidance is now $6 billion.' };
  const updated = replayContext(state, time, { AMD: snapshot(time, [amended]) });
  assert.equal(original.dossiers.length, 1);
  assert.equal(updated.dossiers.length, 1);
  assert.notEqual(updated.dossiers[0].fingerprint, original.dossiers[0].fingerprint);
  const rumor = { ...event, url: 'https://amd.com.unrelated.example/guidance' };
  const unconfirmed = replayContext({}, time, { AMD: snapshot(time, [rumor], { date: '2026-12-23' }) });
  assert.equal(unconfirmed.dossiers.length, 0);
  assert.equal(unconfirmed.deferred[0].reason, 'SOURCE_UNCONFIRMED');
  assert.equal(unconfirmed.agenda[0].status, 'UNCONFIRMED');
  assert.equal(replayContext({}, time, { AMD: snapshot(time, [event]) },
    { AMD: { ok: true, asOfMs: Date.parse('2026-12-18T13:59:00Z') } }).deferred[0].reason,
  'QUOTE_PRECEDES_PUBLICATION');
  const hosts = { ORCL: 'investor.oracle.com', AMD: 'ir.amd.com', MSFT: 'Microsoft.com', NVDA: 'investor.nvidia.com' };
  const fourReleases = Object.fromEntries(Object.entries(hosts).map(([asset, host]) => [asset,
    snapshot(time, [article(`${asset} reports financial results`, `https://${host}/releases/results`, '2026-12-18T14:00:00Z')])
  ]));
  const capped = replayContext({}, time, fourReleases);
  assert.equal(capped.dossiers.length, 3);
  assert.equal(capped.deferred[0].reason, 'DEFERRED');
});

test('a sole news vote cannot dispatch even a virtual transaction', () => {
  const control = { finalDecision: { decision: 'SELL' }, agentCouncilRecord: { supportingAgents: ['NewsAgent'] },
    riskSellRecord: { independentBearishFamilies: ['NEWS'] } };
  assert.equal(news.hasIndependentSupport(control), false);
  assert.equal(news.hasIndependentSupport({ ...control, riskSellRecord: { independentBearishFamilies: ['NEWS', 'TRAILING'] } }), true);
});

test('SHADOW scan reserves before asking, sends one shortlist and routes a news-only proposal to the risk veto', async () => {
  const time = '2026-12-18T15:00:00Z';
  const event = article('NVIDIA lowers revenue guidance', 'https://nvidia.com/releases/guidance', '2026-12-18T14:15:00Z');
  const scanStart = source.indexOf('async function scanMarket(');
  const scanEnd = source.indexOf('// v10.16 — Research Knowledge Layer', scanStart);
  let prompts = 0;
  let providerRoutes = 0;
  let reserved = false;
  const sandbox = {
    VERSION: 'fixture', TRADING_MODE: 'PAPER', TRADING_MODE_LABEL: 'SHADOW',
    SHADOW_NEWS_PRIORITY_ENABLED: true, PAPER_TRADING_ENABLED: true, LIVE_TRADING_ENABLED: false,
    runtimeState: { shadowNewsPriority: news.compactState() }, WATCHLIST: instruments, shadowNewsPriority: news,
    automaticRunDedupCheck: () => ({ skipped: false }), markAutomaticRun() {},
    buildRuntimeContext: async () => ({
      dataIntegrityAgent: { comparisons: { NVDA: { executionSafe: true } } },
      technicalAnalysisAgent: { assets: { NVDA: {} } }, intelligenceAnalysisAgent: { assets: { NVDA: {} } },
      marketSummary: {}, foundationAgents: {}
    }),
    planShadowNewsReview: () => replayContext(sandbox.runtimeState.shadowNewsPriority, time, { NVDA: snapshot(time, [event]) }),
    summarizeShadowNewsReview: (plan, status, calls) => ({ status, calls, assets: plan.dossiers.map(row => row.asset) }),
    async flushPersistentState() {
      sandbox.runtimeState.shadowNewsPriority = JSON.parse(JSON.stringify(sandbox.runtimeState.shadowNewsPriority));
      reserved = Object.keys(sandbox.runtimeState.shadowNewsPriority.attempts).length > 0;
      return reserved;
    },
    Date: { now: () => Date.parse(time) },
    async askDecisionAgent(_p, _m, _t, _s, _f, shortlist) {
      prompts++;
      assert.ok(reserved);
      assert.equal(shortlist.length, 1);
      return { decision: 'SELL', asset: shortlist[0].asset };
    },
    buildMacroCreditFundamentalRegimeAgent() {}, buildRiskSellIntelligenceAgent() {},
    buildAgentCouncil() {}, buildFoundationAgents() {}, getPreferredNextAssets: () => [],
    MAX_RATE_AGE_MINUTES: 30,
    riskController: decision => ({ approved: true, finalDecision: decision,
      agentCouncilRecord: { supportingAgents: ['NewsAgent'] } }),
    randomUUID: () => 'fixture', recordTraderShadowScan() {}, decisionMarketEvidence() {}, recordPaperDecision() {},
    buildDecisionDiagnostics() {}, memoryStatus() {}, compactMemoryStatus() {}, addLog() {}, addAudit() {},
    markPaperPortfolio() {}, paperPortfolioResponse() {}, extractPortfolioSummary() {}, recordEquitySnapshot() {},
    executeControlledDecision() { providerRoutes++; throw Error('UNEXPECTED_EXECUTION'); },
    processTraderExecution() { providerRoutes++; throw Error('UNEXPECTED_REAL_EXECUTION'); },
    fetch() { providerRoutes++; throw Error('UNEXPECTED_NETWORK'); }
  };
  sandbox.global = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source.slice(scanStart, scanEnd), sandbox);
  const result = await sandbox.scanMarket('fixture');
  assert.equal(result.shadow_news_review.status, 'RISK_VETO');
  assert.equal(result.decision.decision, 'HOLD');
  const duplicate = await sandbox.scanMarket('fixture-restart');
  assert.equal(duplicate.shadow_news_review.status, 'SKIPPED_NO_NEW_EVENT');
  assert.equal(prompts, 1);
  assert.equal(providerRoutes, 0);

  sandbox.runtimeState.shadowNewsPriority = news.compactState();
  sandbox.riskController = decision => ({ approved: true, finalDecision: decision,
    agentCouncilRecord: { supportingAgents: ['TechnicalAnalysisAgent'] } });
  let virtualCloses = 0;
  sandbox.executePaperSell = () => { virtualCloses++; return { simulated: true, executionAttempted: false }; };
  sandbox.executeSell = () => { providerRoutes++; throw Error('UNEXPECTED_BROKER_ROUTE'); };
  vm.runInContext(source.slice(source.indexOf('async function executeControlledDecision('), source.indexOf('function planShadowNewsReview(')), sandbox);
  const approved = await sandbox.scanMarket('fixture-corroboration');
  assert.equal(approved.shadow_news_review.status, 'RISK_APPROVED');
  assert.equal(approved.execution.simulated, true);
  assert.equal(virtualCloses, 1);
  assert.equal(providerRoutes, 0);
});

test('only SHADOW uses the shortlist and one provider attempt even on a format error', async (t) => {
  const env = { ...process.env };
  process.env.TRADING_MODE = 'SHADOW';
  process.env.SHADOW_NEWS_PRIORITY_ENABLED = 'true';
  process.env.OPENAI_API_KEY = 'fixture-key';
  process.env.STATE_FILE = require('node:path').join(require('node:os').tmpdir(), `sentinel-news-${process.pid}.json`);
  t.after(() => {
    for (const key of ['TRADING_MODE', 'SHADOW_NEWS_PRIORITY_ENABLED', 'OPENAI_API_KEY', 'STATE_FILE']) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  });

  const calls = [];
  let providerError;
  let output = 'ORCL';
  const openai = require.resolve('openai');
  require(openai);
  const original = require.cache[openai].exports;
  require.cache[openai].exports = class MockOpenAI {
    chat = { completions: { create: async (params, options) => {
      calls.push({ params, options });
      if (providerError) throw providerError;
      return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ decision: 'BUY', asset: output }) } }] };
    } } };
  };
  let app;
  try {
    app = require('./index');
  } finally {
    require.cache[openai].exports = original;
  }
  assert.equal(app.envConfiguration().shadowNewsPriorityEnabled, true);
  const durable = { cursor: 9, attempts: { fixture: Date.now() }, agenda: [] };
  app.applyPersistentState({ shadowNewsPriority: durable });
  assert.deepEqual(app.buildPersistentState({ compact: true }).shadowNewsPriority, durable);
  const dossier = { asset: 'ORCL', title: 'Oracle reports financial results', instrumentId: 1135 };
  const portfolio = app.extractPortfolioSummary({ data: { clientPortfolio: { credit: 200, positions: [] } } });
  const decide = () => app.askDecisionAgent(portfolio, { ratesByAsset: {} }, {}, 'news-fixture', {}, [dossier]);
  providerError = Object.assign(new Error('Unsupported format'), { status: 400, code: 'unsupported_value', param: 'response_format' });
  await assert.rejects(decide, { code: 'unsupported_value' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.maxRetries, 0);
  assert.deepEqual(calls[0].params.response_format.json_schema.schema.properties.asset.enum, ['ORCL', 'NONE']);
  const payload = JSON.parse(calls[0].params.messages[1].content);
  assert.equal(payload.shadow_news_dossiers.length, 1);
  assert.equal(payload.shadow_news_dossiers[0].instrumentId, 1135);

  providerError = null;
  output = 'NVDA';
  await assert.rejects(decide, { code: 'AI_DECISION_OUTSIDE_SHORTLIST' });
  output = 'ORCL';
  assert.equal((await decide()).asset, 'ORCL');

  process.env.TRADING_MODE = 'LIVE';
  delete require.cache[require.resolve('./index')];
  const live = require('./index');
  assert.equal(live.envConfiguration().shadowNewsPriorityEnabled, false);
  await assert.rejects(() => live.askDecisionAgent(portfolio, {}, {}, 'news-fixture', {}, [dossier]),
    /SHADOW_NEWS_MODE_REQUIRED/);
  assert.equal(calls.length, 3);
});
