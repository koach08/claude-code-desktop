'use strict';
// Local, deterministic handoff of a trusted user's plan. Never executes a shell,
// starts an agent, reads credentials, changes files or sends plan contents.
const { readFileSync } = require('node:fs');
const allowed = new Set(['codex', 'claude']);
function prepareHandoff(plan) {
  if (!plan || typeof plan !== 'object' || plan.starts_worker !== false ||
      plan.additional_cost_authorized !== false || plan.auto_merge !== false) {
    throw new TypeError('Expected a preview-only plan');
  }
  if (!plan.next) return { action: 'wait', reason: String(plan.reason || 'No approved next task'), startsWorker: false };
  const t = plan.next;
  if (!allowed.has(t.engine) || typeof t.id !== 'string' ||
      typeof t.task !== 'string' || typeof t.title !== 'string' ||
      typeof t.gate !== 'string' || !t.project || t.write !== false ||
      typeof t.project !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(t.project)) {
    throw new TypeError('Invalid read-only handoff task');
  }
  return {
    action: 'review-handoff', taskId: t.id, project: t.project,
    engine: t.engine, title: t.title, task: t.task, gate: t.gate,
    mode: 'read-only', startsWorker: false, extraCostAuthorized: false,
    note: 'Use an authorized local session. Do not auto-run, switch engines, incur fees, push, merge, deploy, or report unverified work as done.'
  };
}
if (require.main === module) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: node src/work-plan.js <local-plan-preview.json>');
    const input = readFileSync(process.argv[2], 'utf8');
    if (Buffer.byteLength(input, 'utf8') > 1024 * 1024) throw new Error('Plan too large');
    process.stdout.write(JSON.stringify(prepareHandoff(JSON.parse(input)), null, 2) + '\n');
  } catch (err) {
    console.error('Plan not prepared:', err.message); process.exitCode = 1;
  }
}
module.exports = { prepareHandoff };
