'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// This test is intended to run with both preloads already active:
// node -r ./ai-cost-optimizer.js -r ./ai-luna-temperature-compat.js --test test-ai-luna-preload-integration.js

test('optimizer + Luna compat removes temperature before provider request and preserves a successful completion', async () => {
  let providerBody = null;
  const previousFetch = global.fetch;

  const fakeProviderFetch = async (_url, init = {}) => {
    providerBody = JSON.parse(String(init.body || '{}'));
    return new Response(JSON.stringify({
      id: 'chatcmpl-leo-test',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: 'gpt-5.6-luna',
      choices: [{ index: 0, message: { role: 'assistant', content: '{"action":"HOLD"}' }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 25,
        completion_tokens: 8,
        total_tokens: 33,
        prompt_tokens_details: { cached_tokens: 0 }
      }
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };

  global.fetch = fakeProviderFetch;

  try {
    const OpenAI = require('openai');
    const client = new OpenAI({ apiKey: 'test-key-not-a-secret', fetch: fakeProviderFetch });
    const response = await client.chat.completions.create({
      model: 'gpt-4.1-mini',
      temperature: 0.1,
      max_tokens: 5000,
      messages: [{ role: 'user', content: 'Return HOLD as JSON.' }],
      response_format: { type: 'json_object' }
    });

    assert.equal(response.model, 'gpt-5.6-luna');
    assert.ok(providerBody);
    assert.equal(providerBody.model, 'gpt-5.6-luna');
    assert.equal(Object.prototype.hasOwnProperty.call(providerBody, 'temperature'), false);
    assert.equal(providerBody.max_completion_tokens, 1200);
    assert.equal(Object.prototype.hasOwnProperty.call(providerBody, 'max_tokens'), false);

    const state = await global.__LEO_AI_COST_STATE__();
    assert.equal(state.primaryModel, 'gpt-5.6-luna');
    assert.equal(state.state.successfulCalls, 1);
    assert.equal(state.state.failedCalls, 0);
    assert.ok(state.state.monthCostUsd > 0);
  } finally {
    global.fetch = previousFetch;
  }
});

test('decision requests distinguish throttling from credit exhaustion without SDK or format retries', async (t) => {
  const started = Date.now();
  let elapsed = 0;
  t.mock.method(Date, 'now', () => started + elapsed);
  process.env.OPENAI_API_KEY = 'test-key-not-a-secret';
  const calls = [];
  let failure = { status: 429, code: 'rate_limit_exceeded' };
  const fakeFetch = async (url, init) => {
    assert.equal(new URL(url).pathname, '/v1/chat/completions');
    calls.push(JSON.parse(init.body));
    const { status, ...error } = failure;
    return Response.json({ error: { message: error.code, ...error } }, { status });
  };
  const entry = require.cache[require.resolve('openai')];
  const OpenAI = entry.exports;
  let app;
  try {
    entry.exports = class TestOpenAI extends OpenAI {
      constructor(options) { super({ ...options, fetch: fakeFetch }); }
    };
    app = require('./index');
  } finally {
    entry.exports = OpenAI;
  }
  t.after(() => { delete process.env.OPENAI_API_KEY; });
  const portfolio = app.extractPortfolioSummary({ data: { clientPortfolio: { credit: 200, positions: [] } } });
  const decide = () => app.askDecisionAgent(portfolio, { ratesByAsset: {} }, {}, 'provider-fixture', {});
  assert.equal(app.envConfiguration().openAiConfiguredModel, process.env.OPENAI_MODEL || 'gpt-4.1-mini');
  assert.equal(app.envConfiguration().openAiModel, 'gpt-5.6-luna');

  await assert.rejects(decide, { code: 'rate_limit_exceeded' });
  assert.equal(calls.length, 1);
  await assert.rejects(decide, { code: 'OPENAI_RATE_LIMIT' });
  assert.equal(calls.length, 1);

  elapsed = 16 * 60 * 1000;
  failure = { status: 429, code: 'credit_balance_exhausted', type: 'insufficient_quota' };
  await assert.rejects(decide, { code: 'credit_balance_exhausted' });
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.model === 'gpt-5.6-luna' && call.response_format.type === 'json_schema'));

  elapsed += 2 * 60 * 60 * 1000;
  await assert.rejects(decide, { code: 'OPENAI_CREDIT_BALANCE_EXHAUSTED' });
  const state = await global.__LEO_AI_COST_STATE__();
  assert.equal(state.providerBreakerReason, 'OPENAI_CREDIT_BALANCE_EXHAUSTED');
  assert.equal(state.state.lastErrorCode, 'credit_balance_exhausted');
  assert.equal(calls.length, 2);
});
