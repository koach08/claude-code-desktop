'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { prepareHandoff } = require('../src/work-plan');
const base = { starts_worker: false, additional_cost_authorized: false, auto_merge: false,
  next: { id: 'demo-audit', title: 'Demo', project: 'demo', engine: 'codex',
    task: 'Audit synthetic example', gate: 'Run fixture tests', write: false } };
test('Codex and Claude handoffs stay local and read-only', () => {
  for (const engine of ['codex','claude']) {
    const result = prepareHandoff({...base, next: {...base.next, engine}});
    assert.equal(result.engine, engine); assert.equal(result.startsWorker, false);
    assert.equal(result.extraCostAuthorized, false);
  }
});
test('wait for a blocked priority', () => {
  assert.equal(prepareHandoff({...base, next: null, reason: 'waiting'}).action, 'wait');
});
test('reject unsafe, malformed or unsupported input', () => {
  for (const plan of [
    {...base, starts_worker: true}, {...base, additional_cost_authorized: true},
    {...base, auto_merge: true}, {...base, next: {...base.next, write: true}},
    {...base, next: {...base.next, project: '/tmp'}},
    {...base, next: {...base.next, engine: 'unknown'}}, {}
  ]) assert.throws(() => prepareHandoff(plan), TypeError);
});
