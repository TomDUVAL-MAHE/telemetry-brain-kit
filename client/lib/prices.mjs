// Prices per model, to turn tokens into an estimate in dollars at API rates. The defaults ship
// with the plugin; the person's own file, in the settings folder, wins model by model.

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson } from './fsx.mjs';
import { pricesFile, tildify } from './paths.mjs';

export const DEFAULT_PRICES_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'prices.json');
export const COST_NOTE = "Estimation au tarif public de l'API, pas une facture : un abonnement ne coûte pas ça.";
// Subagent tokens of a card written before their split by model was kept.
export const UNSPLIT_SUBAGENTS = 'sous-agents (modèle non relevé)';

const PRICE_KEYS = ['input', 'output', 'cache_read', 'cache_write'];
const isPrice = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

export function loadPrices() {
  const defaults = readJson(DEFAULT_PRICES_FILE, {}) || {};
  const models = { ...(isObject(defaults.models) ? defaults.models : {}) };
  let override = 'absent';
  let own = null;
  if (existsSync(pricesFile())) {
    own = readJson(pricesFile(), null);
    override = isObject(own) ? 'used' : 'unreadable';
  }
  if (override === 'used' && isObject(own.models)) {
    for (const [model, entry] of Object.entries(own.models)) {
      if (isObject(entry)) models[model] = { ...(models[model] || {}), ...entry };
    }
  }
  return {
    checked_at: (override === 'used' && own.checked_at) || defaults.checked_at || null,
    source: (override === 'used' && own.source) || defaults.source || null,
    file: tildify(pricesFile()),
    override,
    models,
  };
}

// Exact name, or the name without its date suffix. Never a prefix: a new model must not take
// the price of an older one.
export function priceOf(prices, model) {
  const models = (prices && prices.models) || {};
  const entry = Object.hasOwn(models, model) ? models[model] : models[String(model).replace(/-\d{8}$/, '')];
  return isObject(entry) && PRICE_KEYS.every(key => isPrice(entry[key])) ? entry : null;
}

const tokensOf = u => (u.input || 0) + (u.output || 0) + (u.cache_read || 0) + (u.cache_creation || 0);

// Writes kept one hour cost more; without their own price they take the five-minute one.
function usageCost(u, price) {
  const longWrites = Math.min(u.cache_creation_1h || 0, u.cache_creation || 0);
  const longRate = isPrice(price.cache_write_1h) ? price.cache_write_1h : price.cache_write;
  return ((u.input || 0) * price.input + (u.output || 0) * price.output + (u.cache_read || 0) * price.cache_read
    + ((u.cache_creation || 0) - longWrites) * price.cache_write + longWrites * longRate) / 1e6;
}

// `known_usd` sums what has a price; tokens without one are counted apart, never as zero.
export function cardCost(card, prices) {
  const out = { known_usd: 0, unpriced_tokens: 0, by_model: {} };
  const charge = (model, usage) => {
    const tokens = tokensOf(usage);
    if (!tokens) return;
    const price = priceOf(prices, model);
    const entry = (out.by_model[model] ||= { known_usd: 0, unpriced_tokens: 0 });
    if (price) {
      const usd = usageCost(usage, price);
      out.known_usd += usd;
      entry.known_usd += usd;
    } else {
      out.unpriced_tokens += tokens;
      entry.unpriced_tokens += tokens;
    }
  };
  for (const [model, usage] of Object.entries(card.tokens.by_model || {})) charge(model, usage);
  const sub = card.subagents && card.subagents.tokens;
  if (sub && isObject(sub.by_model)) for (const [model, usage] of Object.entries(sub.by_model)) charge(model, usage);
  else if (sub) charge(UNSPLIT_SUBAGENTS, sub);
  return out;
}

// Nothing priced while some tokens are not: the cost is unknown, not zero.
export function costValue(knownUsd, unpricedTokens) {
  return unpricedTokens > 0 && knownUsd === 0 ? null : Math.round(knownUsd * 10000) / 10000;
}
