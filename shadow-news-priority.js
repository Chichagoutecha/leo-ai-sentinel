'use strict';

const { createHash } = require('node:crypto');

const DAY = 86_400_000;
const LOOKBACK = 3 * DAY;
const MAX_DOSSIERS = 3;
const MAX_ATTEMPTS = 768;
const ISSUER_HOSTS = {
  AMD: ['ir.amd.com'], AMZN: ['ir.aboutamazon.com', 'www.aboutamazon.com'],
  ASTS: ['investors.ast-science.com'], BABA: ['www.alibabagroup.com'],
  'BRK.B': ['berkshirehathaway.com', 'www.berkshirehathaway.com'],
  COIN: ['investor.coinbase.com'], CRWD: ['ir.crowdstrike.com'], GOOG: ['abc.xyz'],
  IONQ: ['investors.ionq.com'], JPM: ['www.jpmorganchase.com'],
  MSFT: ['microsoft.com', 'www.microsoft.com', 'news.microsoft.com'],
  NVDA: ['nvidia.com', 'investor.nvidia.com', 'nvidianews.nvidia.com'],
  ORCL: ['investor.oracle.com', 'www.oracle.com'], PANW: ['investors.paloaltonetworks.com'],
  PLTR: ['investors.palantir.com'], RKLB: ['investors.rocketlabcorp.com']
};
const MONTHS = 'January February March April May June July August September October November December'.split(' ');
const DATE_PATTERN = new RegExp(`\\b(${MONTHS.join('|')})\\s+(\\d{1,2}),?\\s+(20\\d{2})\\b`, 'gi');
const EARNINGS = /\b(?:financial results|(?:first|second|third|fourth|quarterly|fiscal|full.year) (?:quarter )?(?:results|earnings)|q[1-4] (?:fy ?\d{2,4} )?(?:results|earnings))\b/i;
const SCHEDULE = /\b(?:will (?:announce|report|release)|to (?:announce|report|release)|sets? (?:the )?date|schedules? .*earnings call)\b/i;
const GUIDANCE = /\b(?:raises?|increases?|cuts?|lowers?|revises?|withdraws?|reduces?) (?:its )?(?:(?:annual|full.year|fiscal|revenue|earnings) )?(?:guidance|outlook|forecast)\b/i;
const NEGATIVE = /\b(?:cuts?|lowers?|withdraws?|reduces?)\b/i;
const UPDATE = /\b(?:updates?|revises?|raises?|cuts?|lowers?|withdraws?|restates?|amends?)\b/i;

function digest(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 24);
}

function safeUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    url.search = '';
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

function issuerSource(asset, host) {
  return Object.hasOwn(ISSUER_HOSTS, asset) && ISSUER_HOSTS[asset].includes(host);
}

function upcomingDate(text, now, calendarDate) {
  const dates = [...new Set([...text.matchAll(DATE_PATTERN)].map(match => {
    const month = MONTHS.findIndex(item => item.toLowerCase() === match[1].toLowerCase());
    const date = new Date(Date.UTC(Number(match[3]), month, Number(match[2])));
    return date.getUTCDate() === Number(match[2]) ? date.toISOString().slice(0, 10) : null;
  }).filter(Boolean))].filter(date => upcoming(date, now));
  if (dates.includes(calendarDate)) return calendarDate;
  return dates.length === 1 ? dates[0] : null;
}

function upcoming(date, now) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return false;
  const midnight = Math.floor(now / DAY) * DAY;
  const target = Date.parse(date);
  return target >= midnight && target <= midnight + 7 * DAY;
}

function compactState(state = {}, now = Date.now()) {
  const attempts = Object.fromEntries(Object.entries(state.attempts || {})
    .filter(([, at]) => Number.isFinite(at) && at >= now - 14 * DAY)
    .sort((a, b) => b[1] - a[1]).slice(0, MAX_ATTEMPTS));
  const agenda = (Array.isArray(state.agenda) ? state.agenda : [])
    .filter(item => item && upcoming(item.date, now)).slice(0, 60);
  return { cursor: Number.isSafeInteger(state.cursor) && state.cursor >= 0 ? state.cursor : 0, attempts, agenda };
}

function rotate(list, cursor) {
  if (!list.length) return list;
  const offset = cursor % list.length;
  return [...list.slice(offset), ...list.slice(0, offset)];
}

// Reuse the intelligence budget. Rotate both queues if the holdings exceed that budget.
function chooseCoverage({ held, preferred, universe, limit, cursor }) {
  const holdings = [...new Set(held)];
  const heldSet = new Set(holdings);
  const newAssets = [...new Set([...preferred, ...universe])].filter(asset => !heldSet.has(asset));
  if (limit === 1 && holdings.length && newAssets.length) {
    return rotate(cursor % 2 ? newAssets : holdings, Math.floor(cursor / 2)).slice(0, 1);
  }
  const heldAssets = rotate(holdings, cursor);
  const candidates = rotate(newAssets, cursor);
  const slots = candidates.length ? Math.max(0, limit - 1) : limit;
  return [...heldAssets.slice(0, slots), ...candidates, ...heldAssets.slice(slots)].slice(0, limit);
}

function dossierForArticle(asset, instrumentId, article, now, calendarDate) {
  const publishedMs = Date.parse(article.publishedAt);
  if (!Number.isFinite(publishedMs) || publishedMs > now || publishedMs < now - LOOKBACK) return null;
  const title = String(article.title || '').trim().slice(0, 200);
  const summary = String(article.summary || '').slice(0, 1500);
  const url = safeUrl(article.url);
  if (!title || !url) return null;
  const official = issuerSource(asset, url.hostname);
  const isEarnings = EARNINGS.test(title);
  const isGuidance = GUIDANCE.test(title);
  const severe = Array.isArray(article.riskFlags) && article.riskFlags.length > 0;
  if (!isEarnings && !isGuidance && !severe) return null;

  const common = { asset, instrumentId, title, source: official ? url.hostname : String(article.source || 'Unknown').slice(0, 80),
    url: url.href.slice(0, 500), publishedAt: new Date(publishedMs).toISOString() };
  if (isEarnings && SCHEDULE.test(title)) {
    const date = upcomingDate(`${title} ${summary}`, now, calendarDate);
    return date ? { ...common, date, kind: 'EARNINGS', status: official ? 'SCHEDULED' : 'UNCONFIRMED' } : null;
  }
  const kind = isEarnings ? 'EARNINGS' : severe ? 'MATERIAL_ALERT' : 'GUIDANCE';
  const negative = severe || Boolean(isGuidance && NEGATIVE.test(title));
  const key = `${instrumentId}:${kind}:${common.publishedAt.slice(0, 10)}`;
  // Publish only issuer-confirmed facts to the decision layer. Revisions must
  // include changed numeric guidance or explicitly withdraw it.
  const numbers = UPDATE.test(title) ? `${title} ${summary}`.match(/(?:[$€£]\s*\d+(?:\.\d+)?(?:\s*(?:billion|million))?|\d+(?:\.\d+)?\s*%)/gi) || [] : [];
  const revision = [...new Set(numbers.map(number => number.toLowerCase().replace(/\s/g, '')))].sort().slice(0, 8);
  if (isGuidance && /\bwithdraws?\b/i.test(title)) revision.push('withdrawn');
  return {
    ...common, kind, excerpt: summary.slice(0, 600), status: official ? 'CONFIRMED' : 'UNCONFIRMED', negative, key,
    fingerprint: digest(JSON.stringify([key, revision])),
    sourceFingerprint: digest(JSON.stringify([instrumentId, url.href, revision])),
    publishedMs
  };
}

function plan({ now, state, instruments, held, snapshots, quoteChecks, baseline, maxSnapshotAgeMs }) {
  const memory = compactState(state, now);
  const heldSet = new Set(held);
  const agenda = new Map(memory.agenda.map(item => [`${item.instrumentId}:${item.date}`, item]));
  const events = new Map();
  const uncovered = [];
  for (const [asset, instrumentId] of Object.entries(instruments)) {
    const snapshot = snapshots[asset];
    const observed = Date.parse(snapshot?.generatedAt);
    if (!Number.isFinite(observed) || observed > now || now - observed > maxSnapshotAgeMs ||
        !snapshot.newsAgent || (snapshot.newsAgent.healthy === false || snapshot.newsAgent.failures?.length)) uncovered.push(asset);
    if (!Number.isFinite(observed) || observed > now || now - observed > maxSnapshotAgeMs) continue;

    const calendar = snapshot.fundamentalAgent?.metadata?.nextEarnings;
    const date = calendar?.date;
    if (upcoming(date, now)) {
      const key = `${instrumentId}:${date}`;
      if (!agenda.has(key)) agenda.set(key, { asset, instrumentId, date, source: 'Finnhub', status: 'UNCONFIRMED' });
    }
    for (const article of snapshot.newsAgent?.articles || []) {
      if (Date.parse(article.publishedAt) > observed) continue;
      const event = dossierForArticle(asset, instrumentId, article, now, date);
      if (!event) continue;
      if (event.date) {
        const key = `${instrumentId}:${event.date}`;
        if (!agenda.has(key) || event.status === 'SCHEDULED') agenda.set(key, event);
        continue;
      }
      const previous = events.get(event.key);
      if (!previous || (event.status === 'CONFIRMED' && previous.status !== 'CONFIRMED') ||
          (event.status === previous.status && event.publishedMs > previous.publishedMs)) events.set(event.key, event);
    }
  }

  const ordered = [...events.values()].map(event => {
    const holding = heldSet.has(event.asset);
    const quote = quoteChecks[event.asset];
    const priority = (holding && event.negative ? 100 : holding ? 20 : 0) +
      (event.kind === 'MATERIAL_ALERT' ? 45 : event.kind === 'GUIDANCE' ? 40 : 35) +
      Math.max(0, 12 - (now - event.publishedMs) / 3_600_000);
    const reason = event.status !== 'CONFIRMED' ? 'SOURCE_UNCONFIRMED' :
      memory.attempts[event.fingerprint] || memory.attempts[event.sourceFingerprint] ? 'ALREADY_REVIEWED' :
      quote?.ok !== true ? (quote?.reason || 'QUOTE_UNVERIFIED') :
      !Number.isFinite(quote.asOfMs) || quote.asOfMs < event.publishedMs ? 'QUOTE_PRECEDES_PUBLICATION' : 'ELIGIBLE';
    return { ...event, priority, reason, held: holding,
      selectionReason: `${holding && event.negative ? 'Alerte défavorable sur une position détenue' : 'Publication de l’émetteur'} · ${event.kind} · ${event.source}` };
  }).sort((a, b) => b.priority - a.priority || b.publishedMs - a.publishedMs || a.asset.localeCompare(b.asset));

  const dossiers = [];
  const deferred = [];
  for (const event of ordered) {
    if (event.reason !== 'ELIGIBLE' || dossiers.length >= MAX_DOSSIERS || dossiers.some(row => row.asset === event.asset)) {
      deferred.push({ ...event, reason: event.reason === 'ELIGIBLE' ? 'DEFERRED' : event.reason });
    } else {
      dossiers.push(event);
    }
  }

  const publishedEarnings = new Set(ordered.filter(item => item.kind === 'EARNINGS' && item.status === 'CONFIRMED')
    .map(item => `${item.instrumentId}:${item.publishedAt.slice(0, 10)}`));
  memory.agenda = [...agenda.entries()].filter(([key]) => !publishedEarnings.has(key))
    .map(([, item]) => item).sort((a, b) => a.date.localeCompare(b.date)).slice(0, 60);
  return {
    state: { ...memory, cursor: memory.cursor + 1 },
    status: dossiers.length ? 'SELECTED' :
      (uncovered.length === Object.keys(instruments).length || deferred.some(row => !['ALREADY_REVIEWED', 'DEFERRED'].includes(row.reason)))
        ? 'INSUFFICIENT_DATA' : 'SKIPPED_NO_NEW_EVENT',
    dossiers, deferred, uncovered, agenda: memory.agenda,
    baselineAssets: baseline, baselineCallsEstimated: 1
  };
}

function reserve(state, dossiers, now) {
  const attempts = { ...state.attempts };
  for (const dossier of dossiers) {
    attempts[dossier.fingerprint] = now;
    attempts[dossier.sourceFingerprint] = now;
  }
  return compactState({ ...state, attempts }, now);
}

function hasIndependentSupport(control) {
  const technical = control.agentCouncilRecord?.supportingAgents?.includes('TechnicalAnalysisAgent');
  const sellEvidence = control.finalDecision?.decision === 'SELL' &&
    control.riskSellRecord?.independentBearishFamilies?.some(family => ['TECHNICAL', 'TRAILING'].includes(family));
  return Boolean(technical || sellEvidence);
}

module.exports = { compactState, chooseCoverage, plan, reserve, hasIndependentSupport };
