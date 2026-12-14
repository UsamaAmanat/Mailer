'use strict';
/**
 * Per-tick cache shared by the sequencer and the dispatcher: campaign rows,
 * settings, sequence graphs, mailbox budgets, render contexts and SMTP
 * transports. Created at the start of a tick and closed at the end.
 */
const { db, now } = require('../../db');
const { campaignSettings, nodeConfig } = require('../../services/campaignSettings');
const { prepareRenderContext } = require('../../services/render');
const { createSmtpTransport } = require('../../services/mail');
const { zoneOr } = require('../../lib/schedule');

let transportFactory = (mailbox) => createSmtpTransport(mailbox);

/** Test hook: replace how SMTP transports are created. Returns the previous factory. */
function setTransportFactory(fn) {
  const prev = transportFactory;
  transportFactory = fn || ((mailbox) => createSmtpTransport(mailbox));
  return prev;
}

/** Timezone used for a lead's calendar decisions under a campaign's settings. */
function leadTz(lead, settings) {
  if (settings.timezone_mode === 'fixed') return zoneOr(settings.timezone);
  return zoneOr(lead && lead.timezone, settings.timezone);
}

class TickContext {
  constructor(t = now()) {
    this.t = t;
    this.campaigns = new Map();
    this.graphs = new Map();
    this.budgets = new Map();
    this.newLeadBudgets = new Map();
    this.renderCtx = new Map();
    this.misc = new Map();
    this.transports = new Map();
  }

  /** Campaign row with parsed settings (cached). */
  async campaign(id) {
    if (!this.campaigns.has(id)) {
      const row = await db('campaigns').where({ id }).first();
      this.campaigns.set(id, row ? { ...row, settings: campaignSettings(row) } : null);
    }
    return this.campaigns.get(id);
  }

  /** Sequence graph: { byId: Map<id,node>, root: node|null }. Nodes carry parsed `cfg`. */
  async graph(campaignId) {
    if (!this.graphs.has(campaignId)) {
      const nodes = await db('sequence_nodes').where({ campaign_id: campaignId }).orderBy('position').orderBy('id');
      const byId = new Map();
      for (const n of nodes) byId.set(Number(n.id), { ...n, id: Number(n.id), cfg: nodeConfig(n) });
      const root = nodes.find((n) => Number(n.is_root)) || nodes[0] || null;
      this.graphs.set(campaignId, { byId, root: root ? byId.get(Number(root.id)) : null });
    }
    return this.graphs.get(campaignId);
  }

  async renderContext(mailbox) {
    if (!this.renderCtx.has(mailbox.id)) this.renderCtx.set(mailbox.id, await prepareRenderContext(mailbox));
    return this.renderCtx.get(mailbox.id);
  }

  transport(mailbox) {
    if (!this.transports.has(mailbox.id)) this.transports.set(mailbox.id, transportFactory(mailbox));
    return this.transports.get(mailbox.id);
  }

  /** Drop a cached transport (e.g. after a connection error). */
  dropTransport(mailboxId) {
    const tr = this.transports.get(mailboxId);
    if (tr) { try { tr.close(); } catch { /* ignore */ } }
    this.transports.delete(mailboxId);
  }

  close() {
    for (const id of [...this.transports.keys()]) this.dropTransport(id);
  }
}

module.exports = { TickContext, leadTz, setTransportFactory };
