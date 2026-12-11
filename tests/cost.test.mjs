import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { aggregate, sessionRows } from '../client/lib/aggregate.mjs';
import { buildCard } from '../client/lib/card.mjs';
import { buildExport, exportMarkdown } from '../client/lib/export.mjs';
import { cardCost, loadPrices, priceOf, UNSPLIT_SUBAGENTS } from '../client/lib/prices.mjs';
import { readSessionTrace } from '../client/sources/claude-code.mjs';
import { makeSandbox } from './helpers/sandbox.mjs';
import { TranscriptBuilder, makeTempDir, removeDir, writeSubagent } from './helpers/transcript.mjs';

const PRICES = {
  checked_at: '2026-12-11',
  models: {
    'claude-test-1': { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5, cache_write_1h: 4 },
    'claude-test-2': { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
    'claude-test-9': { input: null, output: 5, cache_read: 0.1, cache_write: 1.25 },
  },
};

let sandbox;
beforeEach(() => {
  sandbox = makeSandbox();
  sandbox.use();
});
afterEach(() => sandbox.cleanup());

function cards() {
  const dir = makeTempDir();
  try {
    const a = new TranscriptBuilder({ start: '2026-03-02T12:00:00.000Z' });
    a.human('Explore the repo and fix the test').wait(5).response({
      usage: { input_tokens: 1000, output_tokens: 2000, cache_read_input_tokens: 10000, cache_creation_input_tokens: 4000, cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 3000 } },
    });
    a.wait(5).response({ model: 'claude-test-9', usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
    const fileA = a.writeTo(dir);
    const child = new TranscriptBuilder({ sessionId: a.sessionId, start: '2026-03-02T12:00:01.000Z' });
    child.headless('made-up brief').wait(5).response({ model: 'claude-test-2-20250101', usage: { input_tokens: 100, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
    writeSubagent(fileA, 'one', child);

    const b = new TranscriptBuilder({ cwd: '/home/sam/work/blog', start: '2026-03-03T12:00:00.000Z' });
    b.human('Write the post').wait(5).response({ model: 'claude-test-9', usage: { input_tokens: 5, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
    const fileB = b.writeTo(dir);
    return [buildCard(readSessionTrace(fileA)), buildCard(readSessionTrace(fileB))];
  } finally {
    removeDir(dir);
  }
}

test('a card keeps the one-hour cache writes apart, out of every total, and the subagents by model', () => {
  const [card] = cards();
  assert.equal(card.tokens.cache_creation, 4000);
  assert.equal(card.tokens.cache_creation_1h, 3000);
  assert.equal(card.tokens.total, 1000 + 2000 + 10000 + 4000 + 30);
  assert.equal(card.tokens.by_model['claude-test-1'].cache_creation_1h, 3000);
  assert.equal(card.tokens.total_with_subagents, card.tokens.total + 300);
  assert.deepEqual(card.subagents.tokens.by_model, {
    'claude-test-2-20250101': { input: 100, output: 200, cache_read: 0, cache_creation: 0, cache_creation_1h: 0, responses: 1 },
  });
});

test('a price matches the exact model or the model without its date, never a prefix', () => {
  const prices = loadPrices();
  assert.equal(prices.checked_at, '2026-12-11');
  assert.equal(prices.override, 'absent');
  assert.equal(priceOf(prices, 'claude-opus-5-5').input, 4);
  assert.equal(priceOf(prices, 'claude-haiku-4-5-20251001').output, 5);
  assert.equal(priceOf(prices, 'claude-opus-4-1-20250805').input, 15);
  assert.equal(priceOf(prices, 'claude-opus-5-5-preview'), null);
  assert.equal(priceOf(prices, 'claude-haiku-5-5'), null);
  assert.equal(priceOf(prices, 'claude-test-9'), null);
  assert.equal(priceOf(PRICES, 'claude-test-9'), null);
});

test("the person's price file wins model by model, and an unreadable one leaves the defaults", () => {
  mkdirSync(sandbox.kitDir, { recursive: true });
  const file = join(sandbox.kitDir, 'telemetry-prices.json');
  writeFileSync(file, JSON.stringify({ checked_at: '2027-01-02', team: 'kept', models: { 'claude-opus-5-5': { output: 30 }, 'claude-test-1': PRICES.models['claude-test-1'] } }));
  let prices = loadPrices();
  assert.equal(prices.override, 'used');
  assert.equal(prices.checked_at, '2027-01-02');
  assert.deepEqual(priceOf(prices, 'claude-opus-5-5'), { input: 4, output: 30, cache_read: 0.2, cache_write: 5, cache_write_1h: 8 });
  assert.equal(priceOf(prices, 'claude-test-1').input, 2);

  writeFileSync(file, '{ not json');
  prices = loadPrices();
  assert.equal(prices.override, 'unreadable');
  assert.equal(priceOf(prices, 'claude-opus-5-5').output, 20);
});

test('the cost is summed per day, project and model, and what has no price is unknown, not zero', () => {
  const [a, b] = cards();
  const summary = aggregate([a, b], { prices: PRICES });
  // claude-test-1: 1000×2 + 2000×10 + 10000×0.2 + 1000×2.5 + 3000×4 = 38 500 per million.
  // claude-test-2 (subagent, dated name, no one-hour price): 100×1 + 200×5 = 1 100 per million.
  assert.equal(summary.totals.cost_usd, 0.0396);
  assert.equal(summary.totals.cost_unpriced_tokens, 40);
  assert.deepEqual(summary.by_day.map(d => [d.date, d.cost_usd, d.cost_unpriced_tokens]), [['2026-03-02', 0.0396, 30], ['2026-03-03', null, 10]]);
  assert.deepEqual(summary.by_project.map(p => [p.label, p.cost_usd, p.cost_unpriced_tokens]), [['shop-api', 0.0396, 30], ['blog', null, 10]]);
  const models = Object.fromEntries(summary.by_model.map(m => [m.model, [m.cost_usd, m.cost_unpriced_tokens, m.total]]));
  assert.deepEqual(models, { 'claude-test-1': [0.0385, 0, 17000], 'claude-test-2-20250101': [0.0011, 0, 300], 'claude-test-9': [null, 40, 40] });
  assert.deepEqual(summary.cost.unpriced_models, ['claude-test-9']);
  assert.match(summary.cost.note, /pas une facture/);
  assert.deepEqual(sessionRows([a, b], 10, PRICES).map(r => [r.project, r.cost_usd, r.cost_unpriced_tokens]), [['blog', null, 10], ['shop-api', 0.0396, 30]]);

  assert.equal(aggregate([a, b]).totals.cost_usd, null);
  assert.equal(aggregate([], { prices: PRICES }).totals.cost_usd, 0);
});

test('a card written before the subagents were split by model counts their tokens as unknown', () => {
  const [a] = cards();
  delete a.subagents.tokens.by_model;
  const spent = cardCost(a, PRICES);
  assert.equal(Math.round(spent.known_usd * 10000) / 10000, 0.0385);
  assert.equal(spent.unpriced_tokens, 30 + 300);
  assert.equal(spent.by_model[UNSPLIT_SUBAGENTS].unpriced_tokens, 300);
  const row = aggregate([a], { prices: PRICES }).by_model.find(m => m.model === UNSPLIT_SUBAGENTS);
  assert.deepEqual([row.total, row.cost_usd, row.cost_unpriced_tokens], [300, null, 300]);
});

test('the export carries the cost as an estimate at API rates, with no path', () => {
  const data = buildExport(cards(), { prices: { ...PRICES, file: '~/.brain-kit/telemetry-prices.json' } });
  assert.equal(data.totals.cost_usd, 0.0396);
  assert.ok(!JSON.stringify(data).includes('telemetry-prices.json'));
  const markdown = exportMarkdown(data);
  assert.match(markdown, /Coût estimé : 0,04 \$, sans 40 tokens de modèles sans prix \(claude-test-9\)\. Estimation au tarif public de l'API, pas une facture/);
});
