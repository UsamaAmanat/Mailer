'use strict';
/**
 * Sending engine public API.
 *
 *   runSendTick({ deadline })        worker "send": advance enrollments + dispatch
 *   runMaintenance({ deadline })     worker "maintain": OOO resume, stale claims, A/B, campaign states
 *   forecastCampaign(id, { days })   7-day send estimate (FR-SCH-11)
 *   sendTest({...})                  immediate test send (FR-TPL-9)
 *   assignVariant(enrollment, node, variants)
 */
const { now } = require('../../db');
const log = require('../../lib/logger')('engine');
const { TickContext, setTransportFactory, leadTz } = require('./context');
const { advanceEnrollments, processEnrollment } = require('./sequencer');
const { runDispatch, dispatchMailbox, sendMessage, prepareSend, validationAllows } = require('./dispatcher');
const { capacityFor, effectiveDailyLimit, globalCapStatus, newLeadCapacity } = require('./caps');
const { rehomeOrphans, pickRotation } = require('./rotation');
const { assignVariant, runAutoWinner, twoProportionConfidence, evaluateNode } = require('./variants');
const { runMaintenance, activateScheduledCampaigns, markStaleSending, resumeOooDue } = require('./maintenance');
const { forecastCampaign } = require('./forecast');
const { sendTest } = require('./testSend');
const { evaluateCondition } = require('./conditions');

/**
 * Worker "send" engine step (FR-SND-1).
 * @param {{deadline:number}} opts
 * @returns {Promise<number>} messages sent
 */
async function runSendTick({ deadline = now() + 50000 } = {}) {
  const ctx = new TickContext();
  try {
    await activateScheduledCampaigns();
    await rehomeOrphans(ctx);
    const advanceDeadline = Math.min(deadline, now() + Math.max(1000, (deadline - now()) * 0.4));
    const advanced = await advanceEnrollments(ctx, advanceDeadline);
    const sent = await runDispatch(ctx, deadline);
    if (advanced || sent) log.debug({ advanced, sent }, 'send tick');
    return sent;
  } finally {
    ctx.close();
  }
}

module.exports = {
  runSendTick, runMaintenance, forecastCampaign, sendTest, assignVariant,
  // internals (tests, other modules)
  TickContext, setTransportFactory, leadTz, processEnrollment, advanceEnrollments, runDispatch, dispatchMailbox,
  sendMessage, prepareSend, validationAllows, capacityFor, effectiveDailyLimit, globalCapStatus, newLeadCapacity,
  rehomeOrphans, pickRotation, runAutoWinner, twoProportionConfidence, evaluateNode, evaluateCondition,
  activateScheduledCampaigns, markStaleSending, resumeOooDue,
};
