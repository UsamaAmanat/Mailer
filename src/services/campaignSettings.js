'use strict';
/** Campaign settings & node config accessors with defaults merged in. */
const { j } = require('../db');
const { DEFAULT_CAMPAIGN_SETTINGS, DEFAULT_NODE_CONFIG } = require('../lib/constants');

function isPlainObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, over) {
  if (!isPlainObject(over)) return structuredClone(base);
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(over)) {
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k], v) : v;
  }
  return out;
}

/** Full settings for a campaign row (or a raw settings object). */
function campaignSettings(campaignOrSettings) {
  const raw = campaignOrSettings && 'settings_json' in campaignOrSettings
    ? j(campaignOrSettings.settings_json, {})
    : (campaignOrSettings || {});
  return deepMerge(DEFAULT_CAMPAIGN_SETTINGS, raw);
}

/** Full config for a sequence node row. */
function nodeConfig(node) {
  const base = DEFAULT_NODE_CONFIG[node.type] || {};
  return deepMerge(base, j(node.config_json, {}));
}

module.exports = { campaignSettings, nodeConfig, deepMerge };
