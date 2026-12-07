import test from 'node:test';
import assert from 'node:assert/strict';
import { costUsd, costYen } from './pricing.mjs';
import { isPeak } from './schedule.mjs';
import { decide } from './caps.mjs';
import { pickTask } from './pick-task.mjs';
import { makeBreaker } from './breaker.mjs';

test('pricing', () => {
  const u = { input: 1e6, output: 1e6, cacheRead: 0 };
  assert.ok(Math.abs(costUsd(u) - 5.28) < 1e-9);
  assert.ok(Math.abs(costUsd({ ...u, offPeak: true }) - 2.64) < 1e-9);
  assert.ok(Math.abs(costUsd({ input: 1e6, cacheRead: 1e6 }) - 0.044) < 1e-9);
  assert.equal(costUsd({ ...u, provider: 'copilot' }), 0);
  assert.ok(Math.abs(costYen(u) - 792) < 1e-6);
});
test('schedule JST', () => {
  // Mon 2026-12-07 11:00 JST = 02:00Z -> peak
  assert.equal(isPeak(new Date('2026-12-07T02:00:00Z')), true);
  // 13:30 JST = 04:30Z -> off
  assert.equal(isPeak(new Date('2026-12-07T04:30:00Z')), false);
  // 16:00 JST -> peak; 19:00 JST = 10:00Z -> off
  assert.equal(isPeak(new Date('2026-12-07T07:00:00Z')), true);
  assert.equal(isPeak(new Date('2026-12-07T10:00:00Z')), false);
  // Sat 11:00 JST -> off
  assert.equal(isPeak(new Date('2026-12-05T02:00:00Z')), false);
});
test('caps', () => {
  const caps = { perTask: 100, perDay: 500, total: 1000 };
  assert.equal(decide({ spent: { task: 10, day: 10, total: 10 }, caps, estNext: 20 }).action, 'continue');
  const r = decide({ spent: { task: 90, day: 10, total: 10 }, caps, estNext: 20 });
  assert.equal(r.action, 'pause'); assert.equal(r.cap, 'perTask');
  assert.equal(decide({ spent: {}, caps, offPeakOnly: true, peak: true }).action, 'pause');
  assert.equal(decide({ spent: { task: 90 }, caps: { ...caps, perTask: 200 }, estNext: 20 }).action, 'continue');
});
test('pick-task', () => {
  const t = [
    '- [x] **A-1:** done',
    '- [ ] **B-1:** needs (confirm) x',
    '- [ ] **B-2 [OWEN REVIEW]:** x',
    '- [ ] **B-3 [NEEDS OWEN]:** x',
    '- [ ] **B-4** [!] x',
    '- [ ] **C-1 [model:sonnet]:** go',
    '- [ ] **C-2:** later',
  ].join('\n');
  assert.equal(pickTask(t).id, 'C-1');
  assert.equal(pickTask('- [x] **A:**'), null);
});
test('breaker', () => {
  const b = makeBreaker(3);
  b.record(false); b.record(false); assert.equal(b.halted(), false);
  b.record(true); b.record(false); b.record(false); assert.equal(b.halted(), false);
  assert.equal(b.record(false), true);
});

import { parseUsage, buildPrompt, parseArgs } from './runner.mjs';
test('runner helpers', () => {
  const out = '{"type":"step_finish","part":{"type":"step-finish","tokens":{"input":100,"output":50,"cache":{"read":10,"write":5}}}}\nnoise\n{"type":"text","part":{"type":"text","text":"x\\nlesson here"}}';
  const u = parseUsage(out);
  assert.deepEqual([u.input, u.output, u.cacheRead, u.cacheWrite, u.lesson], [100, 50, 10, 5, 'lesson here']);
  assert.match(buildPrompt('{{REPO}}|{{TASK}}', 'R', ' T '), /^R\|T$/);
  assert.equal(parseArgs(['--dry-run', '--config', 'c']).dryRun, true);
});

import { shellSafePrompt } from './runner.mjs';
test('shellSafePrompt makes a one-line cmd-safe prompt', () => {
  assert.equal(shellSafePrompt('Do A & B\n| "x" <y> 50%^'), 'Do A B x y 50');
});

import { parseCopilotUsage, copilotModel } from './runner.mjs';
const COPILOT_FIXTURE = [
  '{"type":"assistant.message","model":"gpt-6-luna","content":"hi"}',
  'not json',
  '{"type":"result","exitCode":0,"usage":{"premiumRequests":1,"totalApiDurationMs":900,"sessionDurationMs":1200,"codeChanges":{"linesAdded":12,"linesRemoved":3,"filesModified":["a.ts","b.ts"]}}}',
].join('\n');
test('parseCopilotUsage reads the result line and model', () => {
  assert.deepEqual(parseCopilotUsage(COPILOT_FIXTURE), { premiumRequests: 1, model: 'gpt-6-luna', linesAdded: 12, linesRemoved: 3, filesModified: ['a.ts', 'b.ts'], exitCode: 0 });
  assert.equal(parseCopilotUsage('').premiumRequests, 0);
});
test('copilotModel: auto default, DESIGN- uses designModel', () => {
  assert.equal(copilotModel({}, 'FIX-1'), 'auto');
  assert.equal(copilotModel({}, 'DESIGN-X-1'), 'gpt-6-luna');
  assert.equal(copilotModel({ designModel: 'm2' }, 'DESIGN-X-1'), 'm2');
});
