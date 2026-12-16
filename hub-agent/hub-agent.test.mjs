import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { costUsd, costYen } from './pricing.mjs';
import { isPeak } from './schedule.mjs';
import { decide } from './caps.mjs';
import { pickTask } from './pick-task.mjs';
import { makeBreaker } from './breaker.mjs';
import { resolveRunnerRunLock, acquireRunnerRepoLock, updateRunnerRepoLock, releaseRunnerRepoLock, repoRunLockKey } from './runner.mjs';

test('pricing', () => {
  const u = { input: 1e6, output: 1e6, cacheRead: 0 };
  assert.ok(Math.abs(costUsd(u) - 5.28) < 1e-9);
  assert.ok(Math.abs(costUsd({ ...u, offPeak: true }) - 2.64) < 1e-9);
  assert.ok(Math.abs(costUsd({ input: 1e6, cacheRead: 1e6 }) - 0.044) < 1e-9);
  assert.equal(costUsd({ ...u, provider: 'copilot' }), 0);
  assert.ok(Math.abs(costYen(u) - 792) < 1e-6);

  // Explicit inputMiss (OpenCode semantics where inputMiss < cacheRead) + model-aware Flash vs Pro
  const flash = costUsd({
    provider: 'deepseek',
    model: 'deepseek/deepseek-flash',
    inputMiss: 100_000,
    cacheRead: 900_000,
    output: 10_000,
    offPeak: true
  });
  // Flash off-peak: 0.1*0.15 + 0.9*0.003 + 0.01*0.60 = 0.015 + 0.0027 + 0.006 = 0.0237
  assert.ok(Math.abs(flash - 0.0237) < 1e-9);

  const pro = costUsd({
    provider: 'deepseek',
    model: 'deepseek/deepseek-v4-pro',
    inputMiss: 100_000,
    cacheRead: 900_000,
    output: 10_000,
    offPeak: true
  });
  // Pro off-peak: 0.1*0.66 + 0.9*0.022 + 0.01*1.98 = 0.066 + 0.0198 + 0.0198 = 0.1056
  assert.ok(Math.abs(pro - 0.1056) < 1e-9);

  // Custom price table works for future providers (e.g. Gemini paid)
  const custom = costUsd({
    provider: 'gemini',
    model: 'gemini-pro',
    inputMiss: 1e6,
    cacheRead: 0,
    output: 1e6,
    offPeak: true,
    price: { hit: 0.1, miss: 1.0, out: 4.0, peakDiscount: 1 }
  });
  assert.ok(Math.abs(custom - 5.0) < 1e-9);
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
    '- [ ] **B-5:** STOP FOR REVIEW',
    '- [ ] **C-1 [model:sonnet]:** go',
    '- [ ] **C-2:** later',
  ].join('\n');
  assert.equal(pickTask(t).id, 'C-1');
  assert.equal(pickTask(t, 'C-2').id, 'C-2');
  assert.equal(pickTask(t, 'B-3'), null);
  assert.equal(pickTask('- [x] **A:**'), null);
  const dependent = '- [!] **ATTEND-HUB-4:** waiting\n- [ ] **ATTEND-HUB-5 (after ATTEND-HUB-4):** dependent\n- [ ] **TASK-6:** independent';
  assert.equal(pickTask(dependent).id, 'TASK-6');
  assert.equal(pickTask(dependent, 'ATTEND-HUB-5'), null);
  assert.equal(pickTask(dependent.replace('[!]', '[x]'), 'ATTEND-HUB-5').id, 'ATTEND-HUB-5');
});
test('breaker', () => {
  const b = makeBreaker(3);
  b.record(false); b.record(false); assert.equal(b.halted(), false);
  b.record(true); b.record(false); b.record(false); assert.equal(b.halted(), false);
  assert.equal(b.record(false), true);
});

import { parseUsage, inferThinkingMode, computeRunMetrics, isTransientFailure, createSessionGovernor, preflightProviderCheck, buildOpenCodeEnv, killProcessTree, selectOpenCodeModel, selectAgyModelForQuota, shouldRetryTransientFailure, buildPrompt, parseArgs, isAllowanceFailure, readCopilotSessionErrors, runCopilotWithFallback, blockStillOpenTask, commitStagedTask, collectProcessOutput, createSessionConsole, hasInteractiveDesktop, sendTelegramPing, captureReviewBestEffort, validateStagingWorktree, writeState, recordPreflightFailure, deliverStagedTaskToMain, recoverPendingDelivery, runRequiredTaskChecks, boardTaskIsDone, commandFailureDetails, resolvePnpmCommand, mergeBoardQueues, syncBoardQueueFromMain, resolveAgyCommand, parseAgyUsageQuota, parseAgyUsage, main } from './runner.mjs';
import { harvestTaskContext, runLocalScout } from './scout.mjs';
test('runner helpers', () => {
  const out = '{"type":"step_finish","part":{"type":"step-finish","tokens":{"input":100,"output":50,"reasoning":25,"cache":{"read":900,"write":0}}}}\nnoise\n{"type":"text","part":{"type":"text","text":"x\\nlesson here"}}';
  const u = parseUsage(out);
  assert.deepEqual([u.input, u.inputMiss, u.output, u.visibleOutput, u.reasoning, u.cacheRead, u.cacheWrite, u.lesson], [100, 100, 75, 50, 25, 900, 0, 'lesson here']);
  const metrics = computeRunMetrics({
    tokens: { inputMiss: u.inputMiss, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, out: u.output, reasoning: u.reasoning },
    steps: u.steps,
    durationMs: 12000,
    costUsdValue: 0.0012,
    costYen: 0.18,
    diffFiles: 1,
    diffLines: 10
  });
  assert.equal(metrics.cacheHitPct, 90);
  assert.equal(metrics.reasoningPct, 33.3);
  assert.equal(metrics.tokensPerDiffLine, 17.5);
  assert.equal(inferThinkingMode('deepseek', 'deepseek/deepseek-flash'), 'off');
  assert.equal(inferThinkingMode('deepseek', 'deepseek/deepseek-flash-thinking'), 'on');
  assert.equal(inferThinkingMode('deepseek', 'deepseek/pro-low'), 'low');
  assert.match(buildPrompt('{{REPO}}|{{TASK}}', 'R', ' T '), /^R\|T$/);
  assert.equal(parseArgs(['--dry-run', '--config', 'c']).dryRun, true);
  assert.deepEqual(parseArgs(['--recover-delivery', '--config', 'c']), { dryRun: false, stop: false, recoverDelivery: true, config: 'c' });
});

test('running state keeps the runner PID for watchdog liveness checks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-agent-state-'));
  try {
    writeState(dir, { status: 'running', task: 'CAMS-HUB-1', step: 'Copilot CLI session' });
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.equal(state.pid, process.pid);
    assert.equal(state.task, 'CAMS-HUB-1');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('halted state persists the task failure stage, exit code and stderr tail', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-agent-failure-'));
  try {
    writeState(dir, { status: 'halted', task: 'TASK-1', reason: 'focused test failed', failure: { stage: 'checks', exitCode: 1, stderr: 'fixture failure' } });
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.deepEqual(state.failure, { stage: 'checks', exitCode: 1, stderr: 'fixture failure' });
    assert.equal(state.status, 'halted');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('preflight failures are persisted in state and run history', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-agent-preflight-'));
  try {
    const runsFile = path.join(dir, 'runs.jsonl');
    const reason = 'staging worktree is not clean:\nM  BOARD.md';
    recordPreflightFailure(dir, runsFile, 'TASK-1', { provider: 'copilot-cli', model: 'auto' }, reason);
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    const run = JSON.parse(fs.readFileSync(runsFile, 'utf8').trim());
    assert.equal(state.status, 'halted');
    assert.equal(state.failure.stage, 'preflight');
    assert.equal(state.failure.stderr, reason);
    assert.equal(run.result, 'preflight-failed');
    assert.equal(run.task, 'TASK-1');
    assert.equal(run.failureStage, 'preflight');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('dirty staging changes resume only for the exact interrupted task', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-agent-resume-'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  try {
    git('init');
    git('branch', '-M', 'staging');
    git('config', 'user.name', 'Alex');
    git('config', 'user.email', 'alex@example.test');
    fs.writeFileSync(path.join(repo, 'fixture.txt'), 'before\n');
    git('add', 'fixture.txt');
    git('commit', '-m', 'fixture');
    assert.deepEqual(validateStagingWorktree(repo, 'CAMS-HUB-1', null), { dirty: false, resumed: false });

    fs.appendFileSync(path.join(repo, 'fixture.txt'), 'partial task work\n');
    assert.throws(() => validateStagingWorktree(repo, 'CAMS-HUB-1', 'OTHER-TASK-1'), /staging worktree is not clean:[\s\S]*fixture\.txt/);
    assert.deepEqual(validateStagingWorktree(repo, 'CAMS-HUB-1', 'CAMS-HUB-1'), { dirty: true, resumed: true });
    assert.match(fs.readFileSync(path.join(repo, 'fixture.txt'), 'utf8'), /partial task work/);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('BOARD queue merge preserves main additions and completed or blocked statuses', () => {
  const main = [
    '- [ ] **MAIN-ONLY:** main addition',
    '- [x] **DONE-1:** completed on main',
    '- [!] **BLOCKED-1:** blocked on main',
    '- [ ] **OPEN-1:** open on both'
  ].join('\n');
  const staging = [
    '- [ ] **STAGED-1:** staged-only line',
    '- [ ] **DONE-1:** stale open copy',
    '- [ ] **BLOCKED-1:** stale open copy',
    '- [ ] **OPEN-1:** staged open text'
  ].join('\n');
  const merged = mergeBoardQueues(main, staging);
  assert.match(merged, /- \[ \] \*\*STAGED-1:\*\* staged-only line/);
  assert.match(merged, /- \[x\] \*\*DONE-1:\*\* completed on main/);
  assert.match(merged, /- \[!\] \*\*BLOCKED-1:\*\* blocked on main/);
  assert.match(merged, /- \[ \] \*\*MAIN-ONLY:\*\* main addition/);
  assert.match(merged, /- \[ \] \*\*OPEN-1:\*\* staged open text/);
  assert.throws(() => mergeBoardQueues(
    '- [ ] **TASK-1:** one\n- [ ] **TASK-1:** duplicate',
    '- [ ] **TASK-1:** staging'
  ), /duplicate task TASK-1/);
});

test('syncBoardQueueFromMain reads main BOARD via deliveryRepoDir when staging has no origin remote', () => {
  const f = initDeliveryFixture();
  try {
    f.gitAt(f.stage, 'remote', 'remove', 'origin');
    const seedBoard = path.join(f.seed, 'BOARD.md');
    fs.writeFileSync(seedBoard, `${fs.readFileSync(seedBoard, 'utf8').trimEnd()}\n- [ ] **MAIN-2:** from main\n`);
    f.gitAt(f.seed, 'add', 'BOARD.md');
    f.gitAt(f.seed, 'commit', '-m', 'add MAIN-2 on main');
    f.gitAt(f.seed, 'push', 'origin', 'main');

    assert.equal(syncBoardQueueFromMain(f.stage, f.seed), true);
    const stageBoard = fs.readFileSync(path.join(f.stage, 'BOARD.md'), 'utf8');
    assert.match(stageBoard, /- \[ \] \*\*MAIN-2:\*\* from main/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('syncBoardQueueFromMain is idempotent when main is unchanged since the last sync', () => {
  const f = initDeliveryFixture();
  try {
    f.gitAt(f.stage, 'remote', 'remove', 'origin');
    // staging holds a done task main still has open; the merge must keep the [x]
    const stageBoard = path.join(f.stage, 'BOARD.md');
    fs.writeFileSync(stageBoard, '- [x] **TASK-1:** Update fixture');
    f.gitAt(f.stage, 'add', 'BOARD.md');
    f.gitAt(f.stage, 'commit', '-m', 'mark TASK-1 done on staging');

    assert.equal(syncBoardQueueFromMain(f.stage, f.seed), true);
    assert.equal(syncBoardQueueFromMain(f.stage, f.seed), false);
    assert.ok(fs.readFileSync(stageBoard, 'utf8').includes('- [x] **TASK-1:'));
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('review capture failures are reported without blocking the completed task', async () => {
  const logs = [];
  const error = await captureReviewBestEffort(async () => { throw new Error('fetch failed'); }, (line) => logs.push(line));
  assert.equal(error, 'review screenshot capture failed: fetch failed');
  assert.match(logs[0], /committed task will continue/);
  assert.equal(await captureReviewBestEffort(async () => {}, () => {}), null);
});

import { shellSafePrompt } from './runner.mjs';
test('shellSafePrompt makes a one-line cmd-safe prompt', () => {
  assert.equal(shellSafePrompt('Do A & B\n| "x" <y> 50%^'), 'Do A B x y 50');
});

import { parseCopilotUsage, parseCopilotUsageSnapshot, copilotModel } from './runner.mjs';
const COPILOT_FIXTURE = [
  '{"type":"assistant.message","model":"gpt-6-luna","content":"hi"}',
  'not json',
  '{"type":"result","exitCode":0,"usage":{"premiumRequests":1,"totalApiDurationMs":900,"sessionDurationMs":1200,"codeChanges":{"linesAdded":12,"linesRemoved":3,"filesModified":["a.ts","b.ts"]}}}',
].join('\n');
test('parseCopilotUsage reads the result line and model', () => {
  assert.deepEqual(parseCopilotUsage(COPILOT_FIXTURE), { premiumRequests: 1, model: 'gpt-6-luna', linesAdded: 12, linesRemoved: 3, filesModified: ['a.ts', 'b.ts'], exitCode: 0 });
  assert.equal(parseCopilotUsage('').premiumRequests, 0);
});
test('parseCopilotUsageSnapshot converts the CLI AI-credit total', () => {
  assert.deepEqual(parseCopilotUsageSnapshot({ totalNanoAiu: 2_500_000_000, totalPremiumRequestCost: 1 }), { aiCredits: 2.5, premiumRequestCost: 1 });
  assert.equal(parseCopilotUsageSnapshot('not json'), null);
});
test('copilotModel: auto default, DESIGN- uses designModel', () => {
  assert.equal(copilotModel({}, 'FIX-1'), 'auto');
  assert.equal(copilotModel({}, 'DESIGN-X-1'), 'gpt-6-luna');
  assert.equal(copilotModel({ designModel: 'm2' }, 'DESIGN-X-1'), 'm2');
});

test('fake failing Copilot dry run switches to the next account and retries exactly once', async () => {
  let runs = 0;
  const calls = [];
  const logs = [];
  const run = async (_cfg, _model, prompt) => {
    calls.push(prompt);
    runs++;
    return runs === 1 ? { code: 1, out: 'Copilot premium requests exhausted', ms: 1 } : { code: 0, out: 'ok', ms: 1 };
  };
  const request = async (url, options) => {
    if (url.endsWith('?accounts=1')) return { ok: true, json: async () => ({ accounts: [{ login: 'alex-one', active: true }, { login: 'alex-two', active: false }] }) };
    assert.equal(JSON.parse(options.body).login, 'alex-two');
    return { ok: true, json: async () => ({ accounts: [{ login: 'alex-one', active: false }, { login: 'alex-two', active: true }] }) };
  };
  const result = await runCopilotWithFallback({ accountsApiUrl: 'http://fake/api' }, 'auto', 'same prompt', run, request, (line) => logs.push(line));
  assert.equal(isAllowanceFailure('HTTP 429: rate limit exceeded'), true);
  assert.equal(isAllowanceFailure('rate_limit_exceeded'), true);
  assert.equal(isAllowanceFailure('model returned invalid JSON'), false);
  assert.deepEqual(result, { result: { code: 0, out: 'ok', ms: 1 }, attempts: [{ code: 1, out: 'Copilot premium requests exhausted', ms: 1 }, { code: 0, out: 'ok', ms: 1 }], switchedAccount: 'alex-two', switchError: null });
  assert.equal(runs, 2);
  assert.deepEqual(calls, ['same prompt', 'same prompt']);
  assert.match(logs[0], /switched account to alex-two.*retrying the same task once/);
});

test('Copilot monthly quota session error switches accounts even when CLI output omits it', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-session-errors-'));
  const firstSession = '00000000-0000-4000-8000-000000000001';
  const secondSession = '00000000-0000-4000-8000-000000000002';
  const eventDir = path.join(home, 'session-state', firstSession);
  fs.mkdirSync(eventDir, { recursive: true });
  fs.writeFileSync(path.join(eventDir, 'events.jsonl'), JSON.stringify({ type: 'session.error', data: { message: 'You have exceeded your monthly quota' } }) + '\n');
  const oldHome = process.env.COPILOT_HOME;
  process.env.COPILOT_HOME = home;
  try {
    let runs = 0;
    const run = async () => ++runs === 1
      ? { code: 1, out: '', ms: 1, sessionId: firstSession }
      : { code: 0, out: 'ok', ms: 1, sessionId: secondSession };
    const request = async (url, options) => {
      if (url.endsWith('?accounts=1')) return { ok: true, json: async () => ({ accounts: [{ login: 'alex-one', active: true }, { login: 'alex-two', active: false }] }) };
      assert.equal(JSON.parse(options.body).login, 'alex-two');
      return { ok: true, json: async () => ({ accounts: [{ login: 'alex-one', active: false }, { login: 'alex-two', active: true }] }) };
    };
    const result = await runCopilotWithFallback({ accountsApiUrl: 'http://fake/api' }, 'auto', 'same prompt', run, request, () => {});
    assert.match(readCopilotSessionErrors(firstSession, home), /monthly quota/);
    assert.equal(result.result.sessionId, secondSession);
    assert.equal(result.switchedAccount, 'alex-two');
    assert.equal(runs, 2);
  } finally {
    if (oldHome === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = oldHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('same-task guard changes exactly one still-open board line into a blocked line', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-agent-board-'));
  try {
    fs.writeFileSync(path.join(repo, 'BOARD.md'), '- [ ] **TASK-1:** Do it\n- [ ] **TASK-2:** Later\n');
    assert.equal(blockStillOpenTask(repo, 'TASK-1', 'runner said ok but line remains'), true);
    const board = fs.readFileSync(path.join(repo, 'BOARD.md'), 'utf8');
    assert.match(board, /^- \[!\] \*\*TASK-1:\*\* Do it \(blocked: runner said ok but line remains\)/m);
    assert.equal(blockStillOpenTask(repo, 'MISSING', 'not found'), false);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('command failures keep the real exit status and diagnostic output', () => {
  const details = commandFailureDetails({
    status: 1,
    code: null,
    signal: null,
    stdout: Buffer.from('command output'),
    stderr: Buffer.from('permission denied')
  });
  assert.deepEqual(details, {
    exitCode: 1,
    errorCode: null,
    signal: null,
    output: 'command output\npermission denied'
  });
  assert.deepEqual(commandFailureDetails(Object.assign(new Error('spawn failed'), { code: 'EACCES' })), {
    exitCode: null,
    errorCode: 'EACCES',
    signal: null,
    output: ''
  });
});

test('Windows runner resolves the executable pnpm shim instead of the non-executable cmd wrapper', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-agent-pnpm-'));
  try {
    const pnpmExe = path.join(root, 'npm', 'node_modules', 'pnpm', 'pnpm.exe');
    fs.mkdirSync(path.dirname(pnpmExe), { recursive: true });
    fs.writeFileSync(pnpmExe, '');
    assert.equal(resolvePnpmCommand('win32', root, root), pnpmExe);
    assert.equal(resolvePnpmCommand('win32', path.join(root, 'missing'), root), 'pnpm');
    assert.equal(resolvePnpmCommand('linux', root, root), 'pnpm');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('staging commit records a completed task once on staging only', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-agent-commit-'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  try {
    git('init');
    git('branch', '-M', 'staging');
    git('config', 'user.name', 'Alex');
    git('config', 'user.email', 'alex@example.test');
    fs.writeFileSync(path.join(repo, 'fixture.txt'), 'before\n');
    git('add', '-A');
    git('commit', '-m', 'fixture base');
    fs.writeFileSync(path.join(repo, 'fixture.txt'), 'after\n');
    const commit = commitStagedTask(repo, 'TASK-1');
    assert.match(commit, /^[0-9a-f]{40,64}$/);
    assert.equal(git('branch', '--show-current'), 'staging');
    assert.equal(git('log', '-1', '--format=%s'), 'feat(agent): TASK-1 staged task');
    assert.equal(git('status', '--porcelain'), '');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('staging commit returns null when nothing changed, without halting', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-agent-commit-nodiff-'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  try {
    git('init');
    git('branch', '-M', 'staging');
    git('config', 'user.name', 'Alex');
    git('config', 'user.email', 'alex@example.test');
    fs.writeFileSync(path.join(repo, 'fixture.txt'), 'unchanged\n');
    git('add', '-A');
    git('commit', '-m', 'fixture base');
    // No change on top of the base commit: a clean no-diff finish.
    assert.equal(commitStagedTask(repo, 'TASK-1'), null);
    assert.equal(git('status', '--porcelain'), '');
    assert.equal(git('log', '-1', '--format=%s'), 'fixture base');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('staging commit failures preserve Git stderr for the halted run state', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-agent-commit-fail-'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  try {
    git('init');
    git('branch', '-M', 'staging');
    git('config', 'user.name', 'Alex');
    git('config', 'user.email', 'alex@example.test');
    fs.writeFileSync(path.join(repo, 'fixture.txt'), 'before\n');
    git('add', '-A');
    git('commit', '-m', 'fixture base');
    fs.writeFileSync(path.join(repo, 'fixture.txt'), 'after\n');
    const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
    fs.writeFileSync(hook, '#!/bin/sh\nprintf "fixture hook failure\\n" >&2\nexit 1\n');
    fs.chmodSync(hook, 0o755);
    assert.throws(() => commitStagedTask(repo, 'TASK-1'), (error) => {
      assert.match(error.stderr.toString(), /fixture hook failure/);
      return true;
    });
    assert.equal(git('branch', '--show-current'), 'staging');
    assert.match(git('status', '--porcelain'), /^M  fixture\.txt$/m);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('runner output is forwarded as child stdout and stderr arrive', async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const forwarded = [];
  const done = collectProcessOutput(child, Date.now(), (chunk) => forwarded.push(chunk));
  child.stdout.write('first chunk\n');
  child.stderr.write('second chunk\n');
  child.emit('close', 0);
  const result = await done;
  assert.equal(result.out, 'first chunk\nsecond chunk\n');
  assert.equal(result.stderr, 'second chunk\n');
  assert.deepEqual(forwarded, ['first chunk\n', 'second chunk\n']);
  assert.equal(result.code, 0);
});

test('one task session terminal streams initial and retry output into the same window', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-agent-console-'));
  const launches = [];
  try {
    assert.equal(hasInteractiveDesktop('win32', { SESSIONNAME: 'Console' }), true);
    assert.equal(hasInteractiveDesktop('win32', { SESSIONNAME: 'Services' }), false);
    const write = createSessionConsole({
      stateDir: dir,
      taskId: 'TASK-1',
      provider: 'copilot-cli',
      platform: 'win32',
      env: { SESSIONNAME: 'Console' },
      launcher: (logPath, title) => {
        launches.push({ logPath, title });
        return new EventEmitter();
      },
      writeStdout: () => {}
    });
    for (const output of ['first attempt\n', 'retry output\n']) {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      const done = collectProcessOutput(child, Date.now(), write);
      child.stdout.write(output);
      child.emit('close', 0);
      await done;
    }
    assert.equal(launches.length, 1);
    assert.match(launches[0].title, /TASK-1/);
    const log = fs.readFileSync(launches[0].logPath, 'utf8');
    assert.match(log, /Hub Agent session: copilot-cli \/ TASK-1/);
    assert.match(log, /first attempt\nretry output\n/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('session terminal is optional without an interactive desktop', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-agent-no-console-'));
  let launches = 0;
  try {
    createSessionConsole({
      stateDir: dir,
      taskId: 'TASK-1',
      provider: 'deepseek',
      platform: 'win32',
      env: { SESSIONNAME: 'Services' },
      launcher: () => { launches++; },
      writeStdout: () => {}
    });
    assert.equal(launches, 0);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('required checks run the changed Hub tests and type-check before delivery', () => {
  const calls = [];
  const check = runRequiredTaskChecks('C:\\repo', ['apps/hub/src/lib/example.test.ts', 'apps/hub/src/lib/example.ts'], (command, args) => {
    calls.push([command, args]);
    return Buffer.from('');
  });
  const pnpm = resolvePnpmCommand();
  assert.deepEqual(calls.map(([command]) => command), ['git', pnpm, pnpm]);
  assert.deepEqual(calls[1][1], ['--filter', 'hub', 'exec', 'vitest', 'run', 'src/lib/example.test.ts', '--reporter=dot']);
  assert.deepEqual(calls[2][1], ['--filter', 'hub', 'check']);
  assert.equal(check.length, 3);
});

test('a failed required test stops the check sequence before type-check or delivery', () => {
  const calls = [];
  assert.throws(() => runRequiredTaskChecks('C:\\repo', ['apps/hub/src/lib/example.test.ts', 'apps/hub/src/lib/example.ts'], (command, args) => {
    calls.push([command, args]);
    if (command === resolvePnpmCommand()) throw new Error('test command failed');
    return Buffer.from('');
  }), /test command failed/);
  assert.equal(calls.length, 2);
});

function initDeliveryFixture(conflict = false, contextual = false, withIndex = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-agent-delivery-'));
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const stage = path.join(root, 'staging');
  const gitAt = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const configUser = (cwd) => {
    gitAt(cwd, 'config', 'user.name', 'Alex');
    gitAt(cwd, 'config', 'user.email', 'alex@example.test');
  };
  execFileSync('git', ['init', '--bare', '--initial-branch=main', origin]);
  execFileSync('git', ['init', '--initial-branch=main', seed]);
  configUser(seed);
  gitAt(seed, 'remote', 'add', 'origin', origin);
  fs.writeFileSync(path.join(seed, 'BOARD.md'), '- [ ] **TASK-1:** Update fixture\n');
  if (withIndex) {
    fs.mkdirSync(path.join(seed, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(seed, 'docs', 'INDEX.md'), '# Documentation\n\n- first entry\n- middle entry\n- last entry\n');
  }
  const sharedBase = contextual ? '## Usage\n\n6. Existing rule.\n\n## Reading\n' : 'stable\nbase\n';
  const taskShared = contextual
    ? '## Usage\n\n6. Existing rule.\n7. Task rule.\n\n## Reading\n'
    : 'stable\ntask change\n';
  const remoteShared = contextual
    ? '## Usage\n\n6. Existing rule.\n\n## Agent run records\n\n- Main-only section.\n\n## Reading\n'
    : 'stable\nremote\n';
  fs.writeFileSync(path.join(seed, 'shared.txt'), sharedBase);
  gitAt(seed, 'add', '-A');
  gitAt(seed, 'commit', '-m', 'fixture base');
  gitAt(seed, 'push', '-u', 'origin', 'main');
  execFileSync('git', ['clone', origin, stage]);
  gitAt(stage, 'branch', '-M', 'staging');
  configUser(stage);
  fs.writeFileSync(path.join(stage, 'pending-review.txt'), 'must not reach main\n');
  gitAt(stage, 'add', 'pending-review.txt');
  gitAt(stage, 'commit', '-m', 'historical pending review');
  fs.mkdirSync(path.join(stage, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(stage, 'scripts', 'board.mjs'), [
    "import fs from 'node:fs';",
    "const [action, taskId] = process.argv.slice(2);",
    "if (action !== 'done' || taskId !== 'TASK-1') process.exit(1);",
    "const board = fs.readFileSync('BOARD.md', 'utf8');",
    "const updated = board.replace('- [ ] **TASK-1:', '- [x] **TASK-1:');",
    "if (updated === board) throw new Error(`fixture task line was not open: ${JSON.stringify(board)}`);",
    "fs.writeFileSync('BOARD.md', updated);",
    ''
  ].join('\n'));
  gitAt(stage, 'add', 'scripts/board.mjs');
  gitAt(stage, 'commit', '-m', 'fixture board helper');
  if (conflict || contextual) {
    fs.writeFileSync(path.join(seed, 'shared.txt'), remoteShared);
    gitAt(seed, 'add', 'shared.txt');
    gitAt(seed, 'commit', '-m', 'concurrent main update');
    gitAt(seed, 'push', 'origin', 'main');
  }
  fs.writeFileSync(path.join(stage, 'shared.txt'), taskShared);
  gitAt(stage, 'add', 'shared.txt');
  gitAt(stage, 'commit', '-m', 'feat(agent): TASK-1 staged task');
  return { root, origin, stage, seed, gitAt, taskCommit: gitAt(stage, 'rev-parse', 'HEAD') };
}

function commitReviewedDelivery(f, patchHash = null, additionalFiles = []) {
  const patch = execFileSync('git', ['diff', '--binary', `${f.taskCommit}^`, f.taskCommit], { cwd: f.stage, encoding: 'utf8' });
  const digest = patchHash ?? createHash('sha256').update(patch).digest('hex');
  const boardPath = path.join(f.seed, 'BOARD.md');
  fs.writeFileSync(boardPath, fs.readFileSync(boardPath, 'utf8').replace('- [ ] ', '- [x] '));
  fs.writeFileSync(path.join(f.seed, 'shared.txt'), 'stable\ntask change\n');
  for (const file of additionalFiles) {
    const fullPath = path.join(f.seed, file);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, 'verified test evidence\n');
  }
  f.gitAt(f.seed, 'add', 'BOARD.md', 'shared.txt');
  if (additionalFiles.length) f.gitAt(f.seed, 'add', ...additionalFiles);
  f.gitAt(f.seed, 'commit', '-m', 'feat(agent): TASK-1 staged task', '-m',
    [
      `Staged-Commit: ${f.taskCommit}`,
      `Staged-Patch-SHA256: ${digest}`,
      'Delivery-Checks: passed',
      ...additionalFiles.map((file) => `Delivery-Additional-File: ${file}`)
    ].join('\n'));
  f.gitAt(f.seed, 'push', 'origin', 'main');
  return f.gitAt(f.seed, 'rev-parse', 'HEAD');
}

test('delivery pushes one task-only commit to main, excluding older staging reviews', () => {
  const f = initDeliveryFixture();
  try {
    fs.writeFileSync(path.join(f.seed, 'unrelated-local.txt'), 'preserve local change\n');
    f.gitAt(f.seed, 'add', 'unrelated-local.txt');
    const mainStatusBefore = f.gitAt(f.seed, 'status', '--porcelain');
    const stateDir = path.join(f.root, 'state');
    const delivered = deliverStagedTaskToMain(f.stage, f.taskCommit, 'TASK-1', stateDir, f.seed);
    const mainBoard = f.gitAt(f.origin, '--git-dir', f.origin, 'show', 'main:BOARD.md');
    const mainText = f.gitAt(f.origin, '--git-dir', f.origin, 'show', 'main:shared.txt');
    assert.match(mainBoard, /^- \[x\] \*\*TASK-1/m);
    assert.equal(mainText, 'stable\ntask change');
    assert.throws(() => f.gitAt(f.origin, '--git-dir', f.origin, 'cat-file', '-e', 'main:pending-review.txt'));
    assert.throws(() => f.gitAt(f.origin, '--git-dir', f.origin, 'cat-file', '-e', 'main:unrelated-local.txt'));
    const stageBoard = path.join(f.stage, 'BOARD.md');
    fs.writeFileSync(stageBoard, fs.readFileSync(stageBoard, 'utf8').replace('- [ ] ', '- [x] ') + '→ delivered\n');
    f.gitAt(f.stage, 'add', 'BOARD.md');
    f.gitAt(f.stage, 'commit', '-m', 'local board delivery marker');
    assert.equal(boardTaskIsDone(f.stage, 'TASK-1'), true);
    assert.equal(deliverStagedTaskToMain(f.stage, f.taskCommit, 'TASK-1', stateDir, f.seed), delivered);
    assert.equal(f.gitAt(f.stage, 'branch', '--show-current'), 'staging');
    assert.equal(f.gitAt(f.stage, 'status', '--porcelain'), '');
    assert.equal(f.gitAt(f.seed, 'status', '--porcelain'), mainStatusBefore);
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'state.json'), 'utf8'));
    assert.equal(state.deliveryCommit, delivered);
    assert.equal(state.deliveryPending, true);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('delivery three-way merges a task change beside a new main section', () => {
  const f = initDeliveryFixture(false, true);
  try {
    deliverStagedTaskToMain(f.stage, f.taskCommit, 'TASK-1', null, f.seed);
    const mainText = f.gitAt(f.origin, '--git-dir', f.origin, 'show', 'main:shared.txt');
    assert.match(mainText, /7\. Task rule\./);
    assert.match(mainText, /## Agent run records/);
    assert.match(mainText, /## Reading/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('delivery imports staging-only base blobs and preserves concurrent main index edits', () => {
  const f = initDeliveryFixture(false, false, true);
  try {
    const indexPath = path.join(f.stage, 'docs', 'INDEX.md');
    let index = fs.readFileSync(indexPath, 'utf8').replace('- first entry', '- staging-only entry');
    fs.writeFileSync(indexPath, index);
    f.gitAt(f.stage, 'add', 'docs/INDEX.md');
    f.gitAt(f.stage, 'commit', '-m', 'staging-only index base');

    const mainIndexPath = path.join(f.seed, 'docs', 'INDEX.md');
    index = fs.readFileSync(mainIndexPath, 'utf8').replace('- middle entry', '- main middle entry');
    fs.writeFileSync(mainIndexPath, index);
    f.gitAt(f.seed, 'add', 'docs/INDEX.md');
    f.gitAt(f.seed, 'commit', '-m', 'concurrent main index update');
    f.gitAt(f.seed, 'push', 'origin', 'main');

    index = fs.readFileSync(indexPath, 'utf8').replace(/- last entry\r?\n/, '- last entry\n- task last entry\n');
    fs.writeFileSync(indexPath, index);
    f.gitAt(f.stage, 'add', 'docs/INDEX.md');
    f.gitAt(f.stage, 'commit', '-m', 'feat(agent): TASK-1 staged task');
    const taskCommit = f.gitAt(f.stage, 'rev-parse', 'HEAD');

    deliverStagedTaskToMain(f.stage, taskCommit, 'TASK-1', null, f.seed);
    const mainIndex = f.gitAt(f.origin, '--git-dir', f.origin, 'show', 'main:docs/INDEX.md');
    assert.match(mainIndex, /- main middle entry/);
    assert.match(mainIndex, /- task last entry/);
    assert.doesNotMatch(mainIndex, /staging-only entry/);
    assert.equal(f.gitAt(f.seed, 'branch', '--list'), '* main');
    assert.equal(f.gitAt(f.origin, '--git-dir', f.origin, 'branch', '--list'), '* main');
    assert.equal(f.gitAt(f.stage, 'rev-parse', 'HEAD'), taskCommit);
    assert.equal(f.gitAt(f.stage, 'status', '--porcelain'), '');
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('delivery merges adjacent main and task docs index entries and verifies a retry', () => {
  const f = initDeliveryFixture(false, false, true);
  try {
    const stageIndexPath = path.join(f.stage, 'docs', 'INDEX.md');
    let index = fs.readFileSync(stageIndexPath, 'utf8').replace('- last entry', '- task last entry');
    fs.writeFileSync(stageIndexPath, index);
    f.gitAt(f.stage, 'add', 'docs/INDEX.md');
    f.gitAt(f.stage, 'commit', '-m', 'feat(agent): TASK-1 staged task');
    const taskCommit = f.gitAt(f.stage, 'rev-parse', 'HEAD');

    const mainIndexPath = path.join(f.seed, 'docs', 'INDEX.md');
    index = fs.readFileSync(mainIndexPath, 'utf8').replace('- middle entry', '- main middle entry');
    fs.writeFileSync(mainIndexPath, index);
    f.gitAt(f.seed, 'add', 'docs/INDEX.md');
    f.gitAt(f.seed, 'commit', '-m', 'concurrent main index update');
    f.gitAt(f.seed, 'push', 'origin', 'main');

    const stateDir = path.join(f.root, 'state');
    const delivered = deliverStagedTaskToMain(f.stage, taskCommit, 'TASK-1', stateDir, f.seed);
    const mainIndex = f.gitAt(f.origin, '--git-dir', f.origin, 'show', 'main:docs/INDEX.md');
    assert.match(mainIndex, /- main middle entry/);
    assert.match(mainIndex, /- task last entry/);
    assert.doesNotMatch(mainIndex, /<<<<<<<|=======|>>>>>>>/);

    const stateFile = path.join(stateDir, 'state.json');
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    delete state.deliveryCommit;
    fs.writeFileSync(stateFile, JSON.stringify(state));
    assert.equal(deliverStagedTaskToMain(f.stage, taskCommit, 'TASK-1', stateDir, f.seed), delivered);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('delivery keeps overlapping docs index edits halted', () => {
  const f = initDeliveryFixture(false, false, true);
  try {
    const stageIndexPath = path.join(f.stage, 'docs', 'INDEX.md');
    fs.writeFileSync(stageIndexPath, fs.readFileSync(stageIndexPath, 'utf8').replace('- middle entry', '- task middle entry'));
    f.gitAt(f.stage, 'add', 'docs/INDEX.md');
    f.gitAt(f.stage, 'commit', '-m', 'feat(agent): TASK-1 staged task');
    const taskCommit = f.gitAt(f.stage, 'rev-parse', 'HEAD');

    const mainIndexPath = path.join(f.seed, 'docs', 'INDEX.md');
    fs.writeFileSync(mainIndexPath, fs.readFileSync(mainIndexPath, 'utf8').replace('- middle entry', '- main middle entry'));
    f.gitAt(f.seed, 'add', 'docs/INDEX.md');
    f.gitAt(f.seed, 'commit', '-m', 'concurrent main index update');
    f.gitAt(f.seed, 'push', 'origin', 'main');

    assert.throws(() => deliverStagedTaskToMain(f.stage, taskCommit, 'TASK-1', null, f.seed), /docs\/INDEX|conflict|overlaps/i);
    assert.equal(f.gitAt(f.stage, 'rev-parse', 'HEAD'), taskCommit);
    assert.equal(f.gitAt(f.stage, 'status', '--porcelain'), '');
    assert.match(f.gitAt(f.origin, '--git-dir', f.origin, 'show', 'main:docs/INDEX.md'), /- main middle entry/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('delivery retry recognizes a verified task commit when saved delivery state was lost', () => {
  const f = initDeliveryFixture();
  try {
    const stateDir = path.join(f.root, 'state');
    const delivered = deliverStagedTaskToMain(f.stage, f.taskCommit, 'TASK-1', stateDir, f.seed);
    const stateFile = path.join(stateDir, 'state.json');
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    delete state.deliveryCommit;
    fs.writeFileSync(stateFile, JSON.stringify(state));
    const boardFile = path.join(f.stage, 'BOARD.md');
    fs.writeFileSync(boardFile, fs.readFileSync(boardFile, 'utf8').replace('- [ ] ', '- [x] ') + '→ delivered\n');
    f.gitAt(f.stage, 'add', 'BOARD.md');
    f.gitAt(f.stage, 'commit', '-m', 'local board delivery marker');

    assert.equal(deliverStagedTaskToMain(f.stage, f.taskCommit, 'TASK-1', stateDir, f.seed), delivered);
    const commits = f.gitAt(f.origin, '--git-dir', f.origin, 'log', '--format=%s', 'main')
      .split(/\r?\n/).filter((subject) => subject === 'feat(agent): TASK-1 staged task');
    assert.equal(commits.length, 1);
    assert.equal(boardTaskIsDone(f.stage, 'TASK-1'), true);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('explicit recovery recognizes a manually reviewed task commit with exact proof and declared test file', () => {
  const f = initDeliveryFixture();
  try {
    const stateDir = path.join(f.root, 'state');
    fs.mkdirSync(stateDir);
    const manualCommit = commitReviewedDelivery(f, null, ['apps/example.test.ts']);
    writeState(stateDir, {
      status: 'halted', task: 'TASK-1', reason: 'main delivery conflict',
      deliveryPending: true, stagedCommit: f.taskCommit
    });

    const delivered = recoverPendingDelivery({
      repoDir: f.stage, deliveryRepoDir: f.seed, projectLabel: 'Acme Mart'
    }, stateDir);
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'state.json'), 'utf8'));

    assert.equal(delivered, manualCommit);
    assert.equal(state.status, 'idle');
    assert.equal(state.deliveryPending, false);
    assert.equal(state.deliveryRecovery.status, 'succeeded');
    assert.equal(f.gitAt(f.origin, '--git-dir', f.origin, 'rev-parse', 'main'), manualCommit);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('explicit recovery clears pending delivery when main BOARD already marked the task done directly', () => {
  const f = initDeliveryFixture(true);
  try {
    const stateDir = path.join(f.root, 'state');
    fs.mkdirSync(stateDir);
    const seedBoard = path.join(f.seed, 'BOARD.md');
    fs.writeFileSync(seedBoard, fs.readFileSync(seedBoard, 'utf8').replace('- [ ] **TASK-1:', '- [x] **TASK-1:'));
    f.gitAt(f.seed, 'add', 'BOARD.md');
    f.gitAt(f.seed, 'commit', '-m', 'docs(hub): tie off TASK-1 directly on main');
    f.gitAt(f.seed, 'push', 'origin', 'main');
    const tiedOffCommit = f.gitAt(f.seed, 'rev-parse', 'HEAD');
    writeState(stateDir, {
      status: 'halted', task: 'TASK-1', reason: 'main delivery conflict',
      deliveryPending: true, stagedCommit: f.taskCommit
    });

    const delivered = recoverPendingDelivery({
      repoDir: f.stage, deliveryRepoDir: f.seed, projectLabel: 'Acme Mart'
    }, stateDir);
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'state.json'), 'utf8'));

    assert.equal(delivered, tiedOffCommit);
    assert.equal(state.status, 'idle');
    assert.equal(state.deliveryPending, false);
    assert.equal(state.deliveryRecovery.status, 'succeeded');
    assert.equal(boardTaskIsDone(f.stage, 'TASK-1'), true);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('explicit recovery rejects a manual delivery with a mismatched staged patch proof', () => {
  const f = initDeliveryFixture();
  try {
    const stateDir = path.join(f.root, 'state');
    fs.mkdirSync(stateDir);
    commitReviewedDelivery(f, '0'.repeat(64));
    writeState(stateDir, {
      status: 'halted', task: 'TASK-1', reason: 'main delivery conflict',
      deliveryPending: true, stagedCommit: f.taskCommit
    });

    assert.throws(() => recoverPendingDelivery({
      repoDir: f.stage, deliveryRepoDir: f.seed
    }, stateDir), /staged-commit proof does not match/i);
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'state.json'), 'utf8'));
    assert.equal(state.status, 'halted');
    assert.equal(state.deliveryPending, true);
    assert.equal(state.stagedCommit, f.taskCommit);
    assert.equal(state.deliveryRecovery.status, 'failed');
    assert.equal(f.gitAt(f.stage, 'rev-parse', 'HEAD'), f.taskCommit);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('explicit delivery recovery records success and preserves the original failure', () => {
  const f = initDeliveryFixture();
  try {
    const stateDir = path.join(f.root, 'state');
    fs.mkdirSync(stateDir);
    const failure = { stage: 'delivery', stderr: 'fixture push failure' };
    writeState(stateDir, {
      status: 'halted', task: 'TASK-1', reason: 'main delivery failed: fixture push failure',
      failure, deliveryPending: true, stagedCommit: f.taskCommit
    });
    const failedRun = { task: 'TASK-1', stagedCommit: f.taskCommit, result: 'delivery-failed', error: 'fixture push failure' };
    fs.writeFileSync(path.join(stateDir, 'runs.jsonl'), JSON.stringify(failedRun) + '\n');

    const delivered = recoverPendingDelivery({
      repoDir: f.stage, deliveryRepoDir: f.seed, projectLabel: 'Acme Mart', provider: 'copilot-cli', model: 'auto'
    }, stateDir);
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'state.json'), 'utf8'));
    const runs = fs.readFileSync(path.join(stateDir, 'runs.jsonl'), 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));

    assert.equal(f.gitAt(f.origin, '--git-dir', f.origin, 'show', `${delivered}:shared.txt`), 'stable\ntask change');
    assert.equal(state.status, 'idle');
    assert.equal(state.deliveryPending, false);
    assert.equal(state.stagedCommit, f.taskCommit);
    assert.deepEqual(state.failure, failure);
    assert.equal(state.reason, 'main delivery failed: fixture push failure');
    assert.deepEqual(state.deliveryRecovery, { status: 'succeeded', at: state.deliveryRecovery.at, commit: delivered });
    assert.deepEqual(runs[0], failedRun);
    assert.equal(runs[1].result, 'delivery-recovered');
    assert.equal(runs[1].stagedCommit, f.taskCommit);
    assert.equal(runs[1].commit, delivered);
    assert.equal(boardTaskIsDone(f.stage, 'TASK-1'), true);
    assert.equal(f.gitAt(f.stage, 'status', '--porcelain'), '');
    assert.equal(f.gitAt(f.stage, 'cat-file', '-e', `${f.taskCommit}^{commit}`), '');
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('explicit recovery conflict stays halted with the staged task commit intact', () => {
  const f = initDeliveryFixture(true);
  try {
    const stateDir = path.join(f.root, 'state');
    fs.mkdirSync(stateDir);
    const failure = { stage: 'delivery', stderr: 'original delivery failure' };
    writeState(stateDir, {
      status: 'halted', task: 'TASK-1', reason: 'main delivery failed: original delivery failure',
      failure, deliveryPending: true, stagedCommit: f.taskCommit
    });
    const failedRun = { task: 'TASK-1', stagedCommit: f.taskCommit, result: 'delivery-failed', error: 'original delivery failure' };
    fs.writeFileSync(path.join(stateDir, 'runs.jsonl'), JSON.stringify(failedRun) + '\n');

    assert.throws(() => recoverPendingDelivery({
      repoDir: f.stage, deliveryRepoDir: f.seed
    }, stateDir), /patch|conflict|apply/i);
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'state.json'), 'utf8'));

    assert.equal(state.status, 'halted');
    assert.equal(state.deliveryPending, true);
    assert.equal(state.stagedCommit, f.taskCommit);
    assert.deepEqual(state.failure, failure);
    assert.equal(state.reason, 'main delivery failed: original delivery failure');
    assert.match(state.deliveryRecovery.reason, /recovery failed/i);
    assert.equal(state.deliveryRecovery.status, 'failed');
    assert.equal(fs.readFileSync(path.join(stateDir, 'runs.jsonl'), 'utf8').trim(), JSON.stringify(failedRun));
    assert.equal(f.gitAt(f.stage, 'rev-parse', 'HEAD'), f.taskCommit);
    assert.equal(f.gitAt(f.stage, 'status', '--porcelain'), '');
    assert.equal(f.gitAt(f.origin, '--git-dir', f.origin, 'show', 'main:shared.txt'), 'stable\nremote');
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('delivery conflict fails without changing or discarding the staged task commit', () => {
  const f = initDeliveryFixture(true);
  try {
    assert.throws(() => deliverStagedTaskToMain(f.stage, f.taskCommit, 'TASK-1', null, f.seed), /patch|conflict|apply/i);
    assert.equal(f.gitAt(f.stage, 'rev-parse', 'HEAD'), f.taskCommit);
    assert.equal(f.gitAt(f.stage, 'status', '--porcelain'), '');
    assert.equal(f.gitAt(f.origin, '--git-dir', f.origin, 'show', 'main:shared.txt'), 'stable\nremote');
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('normal runner startup leaves pending delivery halted for explicit recovery', async () => {
  const f = initDeliveryFixture();
  try {
    const configPath = path.join(f.root, 'config.json');
    const stateDir = path.join(f.root, 'state');
    fs.mkdirSync(stateDir);
    fs.writeFileSync(configPath, JSON.stringify({
      repoDir: f.stage, deliveryRepoDir: f.seed, provider: 'copilot-cli', model: 'auto',
      projectLabel: 'Acme Mart', stateDir: './state', maxFails: 3
    }));
    const failure = { stage: 'delivery', stderr: 'fixture push failure' };
    writeState(stateDir, {
      status: 'halted', task: 'TASK-1', reason: 'main delivery failed: fixture push failure',
      failure, deliveryPending: true, stagedCommit: f.taskCommit
    });
    const mainBefore = f.gitAt(f.origin, '--git-dir', f.origin, 'rev-parse', 'main');

    assert.equal(await main(['--config', configPath]), 1);
    assert.equal(f.gitAt(f.origin, '--git-dir', f.origin, 'rev-parse', 'main'), mainBefore);
    assert.equal(f.gitAt(f.stage, 'rev-parse', 'HEAD'), f.taskCommit);
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'state.json'), 'utf8'));
    assert.equal(state.status, 'halted');
    assert.equal(state.deliveryPending, true);
    assert.deepEqual(state.failure, failure);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('Telegram task pings use the repository notifier stdin contract', async () => {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let input = '';
  child.stdin.on('data', (chunk) => { input += chunk.toString(); });
  const logs = [];
  const errors = [];
  const ping = sendTelegramPing(
    { repoDir: 'C:\\repo' },
    'Agent task started: TASK-1',
    (_command, args, options) => {
      assert.deepEqual(args, ['C:\\repo\\scripts\\notify-telegram.mjs', '--stdin']);
      assert.equal(options.cwd, 'C:\\repo');
      return child;
    },
    (line) => logs.push(line),
    (line) => errors.push(line)
  );
  await new Promise((resolve) => setImmediate(resolve));
  child.stdout.write('notify-telegram: sent (messageId 7)\n');
  child.emit('close', 0);
  assert.equal(await ping, true);
  assert.deepEqual(JSON.parse(input), { type: 'plain', text: 'Agent task started: TASK-1' });
  assert.match(logs[0], /sent \(messageId 7\)/);
  assert.deepEqual(errors, []);
});

test('Telegram notification failures are surfaced without losing the run failure', async () => {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const logs = [];
  const errors = [];
  const ping = sendTelegramPing(
    { repoDir: 'C:\\repo' },
    'Agent task failed: TASK-1',
    () => child,
    (line) => logs.push(line),
    (line) => errors.push(line)
  );
  await new Promise((resolve) => setImmediate(resolve));
  child.stderr.write('Telegram offline\n');
  child.emit('close', 1);
  assert.equal(await ping, false);
  assert.deepEqual(logs, []);
  assert.match(errors[0], /Telegram offline/);
});

test('session governor enforces turn cap, live perTask budget pause, and repeat-error loop breaker', () => {
  const stepLine = (input = 1000, output = 100, read = 0) => JSON.stringify({
    type: 'step_finish',
    part: { type: 'step-finish', tokens: { input, output, cache: { read, write: 0 } } }
  });

  // Turn cap
  const gTurns = createSessionGovernor({ provider: 'deepseek', model: 'deepseek/deepseek-flash', maxTurns: 2, caps: { perTask: 500 } });
  assert.equal(gTurns.feedLine(stepLine()), null);
  assert.deepEqual(gTurns.feedLine(stepLine())?.failureStage, 'loop-breaker');

  // Live budget cap pauses with status=paused
  const gBudget = createSessionGovernor({ provider: 'deepseek', model: 'deepseek/deepseek-v4-pro', maxTurns: 24, caps: { perTask: 1 }, yenPerUsd: 150, offPeak: true });
  // 100k miss * 0.66/1M = $0.066 = 9.9 yen > 1 yen cap
  const budgetAbort = gBudget.feedLine(stepLine(100_000, 100, 0));
  assert.equal(budgetAbort?.failureStage, 'budget');
  assert.equal(budgetAbort?.status, 'paused');

  // Repeat-error loop breaker resets on success and aborts on 3 identical errors
  const gLoop = createSessionGovernor({ provider: 'deepseek', model: 'deepseek/deepseek-flash', maxRepeatErrors: 3 });
  const errLine = JSON.stringify({ type: 'error', error: { message: 'ENOENT: missing file.ts' } });
  const okLine = JSON.stringify({ part: { type: 'tool-result', state: { status: 'completed' } } });
  assert.equal(gLoop.feedLine(errLine), null);
  assert.equal(gLoop.feedLine(errLine), null);
  assert.equal(gLoop.feedLine(okLine), null);
  assert.equal(gLoop.feedLine(errLine), null);
  assert.equal(gLoop.feedLine(errLine), null);
  assert.equal(gLoop.feedLine(errLine)?.failureStage, 'loop-breaker');
});

test('preflightProviderCheck validates DeepSeek key and balance floor and detects transient errors', async () => {
  assert.equal(isTransientFailure('HTTP 503 service unavailable'), true);
  assert.equal(isTransientFailure('vitest assertion failed'), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-agent-preflight-check-'));
  try {
    await assert.rejects(
      () => preflightProviderCheck({ repoDir: dir, provider: 'deepseek' }, fetch, {}),
      /DEEPSEEK_API_KEY is missing/
    );
    await assert.rejects(
      () => preflightProviderCheck(
        { repoDir: dir, provider: 'deepseek', minBalanceUSD: 1.0 },
        async () => ({ ok: true, json: async () => ({ balance_infos: [{ currency: 'USD', total_balance: '0.50' }] }) }),
        { DEEPSEEK_API_KEY: 'sk-test' }
      ),
      /below floor/
    );
    await preflightProviderCheck(
      { repoDir: dir, provider: 'deepseek', minBalanceUSD: 0.25 },
      async () => ({ ok: true, json: async () => ({ balance_infos: [{ currency: 'USD', total_balance: '2.50' }] }) }),
      { DEEPSEEK_API_KEY: 'sk-test' }
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildOpenCodeEnv injects DEEPSEEK_API_KEY from registry fallback when missing in process env', () => {
  const injected = buildOpenCodeEnv(
    { provider: 'deepseek', model: 'deepseek/deepseek-flash-thinking' },
    'deepseek/deepseek-flash-thinking',
    { PATH: 'C:\\Windows' },
    (name) => (name === 'DEEPSEEK_API_KEY' ? 'sk-from-reg' : '')
  );
  assert.equal(injected.DEEPSEEK_API_KEY, 'sk-from-reg');
  assert.equal(injected.PATH, 'C:\\Windows');

  const preserved = buildOpenCodeEnv(
    { provider: 'deepseek', model: 'deepseek/deepseek-flash' },
    'deepseek/deepseek-flash',
    { DEEPSEEK_API_KEY: 'sk-existing' },
    () => 'sk-from-reg'
  );
  assert.equal(preserved.DEEPSEEK_API_KEY, 'sk-existing');

  const nonDeepseek = buildOpenCodeEnv(
    { provider: 'copilot-cli', model: 'auto' },
    'auto',
    {},
    () => 'sk-from-reg'
  );
  assert.equal(nonDeepseek.DEEPSEEK_API_KEY, undefined);
});

test('session governor idle watchdog aborts frozen silent processes and kills the tree', async () => {
  const startedAt = 1000;
  const gIdle = createSessionGovernor({ startedAt, maxIdleMs: 300_000, maxSessionMs: 1_200_000 });
  assert.equal(gIdle.checkWatchdog(startedAt + 299_999, startedAt), null);
  const aborted = gIdle.checkWatchdog(startedAt + 300_000, startedAt);
  assert.equal(aborted?.failureStage, 'loop-breaker');
  assert.match(aborted?.reason || '', /idle timeout/i);

  const calls = [];
  killProcessTree({ pid: 4321, kill: () => calls.push('direct') }, 'win32', (cmd, args) => calls.push([cmd, args]));
  assert.deepEqual(calls, [['taskkill', ['/pid', '4321', '/T', '/F']]]);

  const child = new EventEmitter();
  child.pid = 9999;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  let ticks = 0;
  const out = collectProcessOutput(child, Date.now(), () => {}, null, {
    tickMs: 15,
    onTick: () => {
      ticks++;
      if (ticks >= 2) child.emit('close', 1);
    }
  });
  const res = await out;
  assert.equal(res.code, 1);
  assert.ok(ticks >= 2);
});

test('mergeBoardQueues tolerates duplicate completed [x] tasks while rejecting open duplicates', () => {
  const main = '- [x] **OLD-1:** Done A\n- [x] **OLD-1:** Done B\n- [ ] **NEW-1:** Open\n';
  const staging = '- [x] **OLD-1:** Done A\n';
  assert.match(mergeBoardQueues(main, staging), /\*\*NEW-1:\*\*/);
  assert.throws(() => mergeBoardQueues('- [ ] **DUP-1:** A\n- [ ] **DUP-1:** B\n', staging), /duplicate task DUP-1/);
});

test('selectOpenCodeModel routes [model:pro] / [effort:high] to proModel and keeps Flash for normal tasks', () => {
  const cfg = { provider: 'deepseek', model: 'deepseek/deepseek-flash-thinking', proModel: 'deepseek/pro-low' };
  assert.equal(selectOpenCodeModel(cfg, '- [ ] **T-1 [effort:low]:** Small tweak'), 'deepseek/deepseek-flash-thinking');
  assert.equal(selectOpenCodeModel(cfg, '- [ ] **T-2 [model:pro]:** Deep refactor'), 'deepseek/pro-low');
  assert.equal(selectOpenCodeModel(cfg, '- [ ] **T-3 [effort:high]:** Tricky bug'), 'deepseek/pro-low');
  assert.equal(selectOpenCodeModel(cfg, '- [ ] **T-4 [model:haiku] [effort:high]:** Scoped'), 'deepseek/deepseek-flash-thinking');
});

test('harvestTaskContext and runLocalScout build a grounded file/export brief with local thinking', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-scout-'));
  try {
    fs.mkdirSync(path.join(repo, 'apps', 'hub', 'src', 'lib', 'server', 'ai-sessions'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'apps', 'hub', 'src', 'lib', 'server', 'ai-reports.ts'), 'export function saveReport() {}\n');
    fs.writeFileSync(path.join(repo, 'apps', 'hub', 'src', 'lib', 'server', 'ai-sessions', 'types.ts'), 'export type AiSession = { id: string };\n');
    const harvest = harvestTaskContext(repo, '- [ ] **AI-SESSIONS-HUB-8:** optional session summary saved as AI report');
    assert.ok(harvest.files.some((f) => f.path.endsWith('ai-reports.ts')));
    assert.ok(harvest.files.some((f) => f.path.endsWith('ai-sessions/types.ts')));

    let sentBody = null;
    const res = await runLocalScout({
      repoDir: repo,
      taskLine: '- [ ] **AI-SESSIONS-HUB-8:** optional session summary saved as AI report',
      thinking: true,
      request: async (_url, opts) => {
        sentBody = JSON.parse(opts.body);
        return { ok: true, json: async () => ({ choices: [{ message: { content: '- Read ai-reports.ts L1 (saveReport).' } }] }) };
      }
    });
    assert.equal(res.usedLocalAi, true);
    assert.equal(sentBody.chat_template_kwargs.enable_thinking, true);
    assert.match(res.brief, /ai-reports\.ts/);
    assert.match(res.brief, /Local AI scout/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('runLocalScout defaults to thinking=false (noReasoning) and agy helpers parse quota + stream-json', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-agy-test-'));
  try {
    fs.mkdirSync(path.join(repo, 'apps', 'hub', 'src', 'routes', 'study', 'calc'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'apps', 'hub', 'src', 'routes', 'study', 'calc', '+page.svelte'), '<script>\n</script>\n<div>calc</div>\n');
    let sentBody = null;
    const scout = await runLocalScout({
      repoDir: repo,
      taskLine: '- [ ] **DESIGN-SLICE-CALC-1:** /study/calc',
      request: async (_url, opts) => {
        sentBody = JSON.parse(opts.body);
        return { ok: true, json: async () => ({ choices: [{ message: { content: '- Edit +page.svelte L1' } }] }) };
      }
    });
    assert.equal(scout.usedLocalAi, true);
    assert.equal(sentBody.reasoning_effort, 'none');
    assert.equal(sentBody.chat_template_kwargs.enable_thinking, false);

    assert.equal(costUsd({ provider: 'agy', model: 'gemini-4-neon-medium', inputMiss: 50000, output: 2000 }), 0);
    assert.equal(inferThinkingMode('agy', 'gemini-4-neon-medium'), 'medium');
    assert.equal(inferThinkingMode('agy', 'gemini-4-hydrogen-low'), 'low');
    assert.equal(resolveAgyCommand('linux', '', ''), 'agy');

    const quotaJson = JSON.stringify({
      command: {
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { window: 'weekly', remaining_fraction: 0.933, reset_time: '2026-12-16T19:51:03Z' },
                { window: '5h', remaining_fraction: 0.922, reset_time: '2026-12-10T08:31:10Z' }
              ]
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                { window: 'weekly', remaining_fraction: 1 },
                { window: '5h', remaining_fraction: 0.02 }
              ]
            }
          ]
        }
      }
    });
    const gemQuota = parseAgyUsageQuota(quotaJson, 'gemini-4-neon-medium');
    assert.equal(gemQuota.fiveHourPct, 92.2);
    assert.equal(gemQuota.weeklyPct, 93.3);
    const claudeQuota = parseAgyUsageQuota(quotaJson, 'claude-sonnet-5-5-medium');
    assert.equal(claudeQuota.fiveHourPct, 2);

    const healthy = await preflightProviderCheck(
      { repoDir: repo, provider: 'agy', model: 'gemini-4-neon-medium' },
      fetch,
      {},
      () => quotaJson
    );
    assert.equal(healthy.agyQuota.fiveHourPct, 92.2);

    await assert.rejects(
      () => preflightProviderCheck(
        { repoDir: repo, provider: 'agy', model: 'claude-sonnet-5-5-medium', minAgyFiveHourPct: 5 },
        fetch,
        {},
        () => quotaJson
      ),
      (err) => err?.code === 'AGY_LOW_QUOTA' && /5h 2%/.test(err.message) && err.quota?.fiveHourPct === 2 && err.quota?.fiveHourReset === null
    );

    const agyGov = createSessionGovernor({ provider: 'agy', model: 'gemini-pro-orchestrator-neon', maxTurns: 160 });
    agyGov.feedLine(JSON.stringify({ event: 'step_update', step_update: { state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 400, cache_read_tokens: 1200, output_tokens: 80, thinking_tokens: 30 } } }));
    assert.equal(agyGov.state.steps, 1);
    assert.equal(agyGov.state.inputMiss, 400);
    assert.equal(agyGov.state.cacheRead, 1200);
    assert.equal(agyGov.state.output, 80);
    assert.equal(agyGov.state.reasoning, 30);

    const stream = [
      JSON.stringify({ event: 'init', conversation_id: 'conv-123', init: { model: 'gemini-4-neon-medium' } }),
      JSON.stringify({ event: 'step_update', conversation_id: 'conv-123', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 12000, output_tokens: 300, thinking_tokens: 100, cache_read_tokens: 10000 } } }),
      JSON.stringify({ event: 'result', conversation_id: 'conv-123', result: { status: 'SUCCESS', response: 'Done.\nLesson: checked layout', num_turns: 2, usage: { input_tokens: 12000, output_tokens: 300, thinking_tokens: 100, cache_read_tokens: 10000 } } })
    ].join('\n');
    const usage = parseAgyUsage(stream);
    assert.equal(usage.sessionId, 'conv-123');
    assert.equal(usage.model, 'gemini-4-neon-medium');
    assert.equal(usage.input_tokens, 12000);
    assert.equal(usage.output_tokens, 300);
    assert.equal(usage.thinking_tokens, 100);
    assert.equal(usage.cache_read_tokens, 10000);
    assert.equal(usage.inputMiss, 12000);
    assert.equal(usage.visibleOutput, 200);
    assert.equal(usage.steps, 2);
    assert.equal(usage.lesson, 'Lesson: checked layout');

    const multiStepStream = [
      JSON.stringify({ event: 'init', conversation_id: 'conv-456', init: { model: 'gemini-pro-orchestrator-neon' } }),
      JSON.stringify({ event: 'step_update', conversation_id: 'conv-456', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 0 } } }),
      JSON.stringify({ event: 'step_update', conversation_id: 'conv-456', step_update: { step_index: 2, state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 50, output_tokens: 10, thinking_tokens: 2, cache_read_tokens: 100 } } }),
      JSON.stringify({ event: 'step_update', conversation_id: 'conv-456', step_update: { step_index: 3, state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 40, output_tokens: 15, thinking_tokens: 3, cache_read_tokens: 150 } } }),
      JSON.stringify({ event: 'result', conversation_id: 'conv-456', result: { status: 'SUCCESS', response: 'Done', num_turns: 1, usage: { input_tokens: 190, output_tokens: 45, thinking_tokens: 10, cache_read_tokens: 250 } } })
    ].join('\n');
    assert.equal(parseAgyUsage(multiStepStream).steps, 3);

    assert.deepEqual(
      selectAgyModelForQuota('gemini-pro-orchestrator-neon', { fiveHourPct: 12 }, { autoStepDown: true }),
      { model: 'gemini-4-carbon-medium', steppedDownFrom: 'gemini-pro-orchestrator-neon' }
    );
    assert.deepEqual(
      selectAgyModelForQuota('gemini-pro-orchestrator-neon', { fiveHourPct: 35 }, { autoStepDown: true }),
      { model: 'gemini-pro-orchestrator-neon', steppedDownFrom: null }
    );
    assert.deepEqual(
      selectAgyModelForQuota('gemini-pro-orchestrator-neon', { fiveHourPct: 10 }, { autoStepDown: false }),
      { model: 'gemini-pro-orchestrator-neon', steppedDownFrom: null }
    );
    assert.deepEqual(
      selectAgyModelForQuota('gemini-4-hydrogen-low', { fiveHourPct: 10 }, { autoStepDown: true }),
      { model: 'gemini-4-hydrogen-low', steppedDownFrom: null }
    );
    assert.equal(shouldRetryTransientFailure({ transient: true, attempt: 0, maxRetries: 2, stopFileExists: false }), true);
    assert.equal(shouldRetryTransientFailure({ transient: true, attempt: 2, maxRetries: 2, stopFileExists: false }), false);
    assert.equal(shouldRetryTransientFailure({ transient: true, attempt: 0, maxRetries: 2, stopFileExists: true }), false);
    assert.equal(shouldRetryTransientFailure({ transient: false, attempt: 0, maxRetries: 2, stopFileExists: false }), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('withGitLockRetry retries transient index.lock errors and gives up on non-lock errors', async () => {
  const { withGitLockRetry } = await import('./runner.mjs');
  let calls = 0;
  const delaysSeen = [];
  const res = withGitLockRetry(() => {
    calls++;
    if (calls < 3) {
      const err = new Error("fatal: Unable to create 'C:/repo/.git/index.lock': File exists.");
      throw err;
    }
    return 'ok';
  }, { delays: [10, 20, 30], wait: (ms) => delaysSeen.push(ms) });
  assert.equal(res, 'ok');
  assert.equal(calls, 3);
  assert.deepEqual(delaysSeen, [10, 20]);

  assert.throws(() => withGitLockRetry(() => {
    throw new Error('fatal: not a git repository');
  }, { delays: [10, 20], wait: () => assert.fail('should not retry non-lock error') }), /not a git repository/);
});

test('withGitLockRetry clears a stale index.lock but leaves a fresh one alone', async () => {
  const { withGitLockRetry } = await import('./runner.mjs');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-agent-lock-'));
  try {
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Alex'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'alex@example.test'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'BOARD.md'), '- [ ] **TASK-1:** stale lock test\n');
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });

    // Plant a stale lock (20s old) and confirm the final retry removes it and commits.
    const lockPath = path.join(repo, '.git', 'index.lock');
    fs.writeFileSync(lockPath, '');
    const staleSecs = Date.now() / 1000 - 20;
    fs.utimesSync(lockPath, staleSecs, staleSecs);

    const waits = [];
    withGitLockRetry(() => {
      execFileSync('git', ['commit', '-m', 'recovered from stale lock'], { cwd: repo, stdio: 'pipe' });
    }, { delays: [10, 20], wait: (ms) => waits.push(ms), cwd: repo });

    assert.deepEqual(waits, [10, 20]);
    assert.equal(fs.existsSync(lockPath), false);
    const subject = execFileSync('git', ['log', '--format=%s', '-1'], { cwd: repo, encoding: 'utf8' }).trim();
    assert.equal(subject, 'recovered from stale lock');

    // A fresh lock must NOT be removed: the retry gives up and rethrows, lock intact.
    fs.writeFileSync(path.join(repo, 'new.txt'), 'x');
    execFileSync('git', ['add', 'new.txt'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(lockPath, '');
    assert.throws(() => withGitLockRetry(() => {
      execFileSync('git', ['commit', '-m', 'must not commit'], { cwd: repo, stdio: 'pipe' });
    }, { delays: [10, 20], wait: () => {}, cwd: repo }), (err) => /index\.lock|Unable to create/.test(`${err?.message || ''}\n${err?.stderr || ''}`));
    assert.equal(fs.existsSync(lockPath), true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('configurable token-saving features: resolveFeatures, selectAgyModelForTask, buildWarmVerifyHint, extractPreviewRoute', async () => {
  const { resolveFeatures, selectAgyModelForTask, buildWarmVerifyHint, extractPreviewRoute } = await import('./runner.mjs');
  const defaults = resolveFeatures({});
  assert.equal(defaults.effortRouting, true);
  assert.equal(defaults.warmVerifyHint, true);
  assert.equal(defaults.designPreviewHook, true);

  const toggled = resolveFeatures({ features: { effortRouting: false, warmVerifyHint: false } });
  assert.equal(toggled.effortRouting, false);
  assert.equal(toggled.warmVerifyHint, false);
  assert.equal(toggled.designPreviewHook, true);

  assert.deepEqual(
    selectAgyModelForTask('gemini-pro-orchestrator-neon', '**X-1 [effort:low]:** test', { fiveHourPct: 80 }, {}),
    { model: 'gemini-4-carbon-medium', steppedDownFrom: 'gemini-pro-orchestrator-neon', steppedDownReason: 'effort:low' }
  );
  // Claude runs stay in the Claude quota group, even if a Gemini stepDownModel is configured.
  assert.deepEqual(
    selectAgyModelForTask('claude-sonnet-5-5-high', '**X-1 [effort:low]:** test', { fiveHourPct: 80 }, { stepDownModel: 'gemini-4-carbon-medium' }),
    { model: 'claude-sonnet-5-5-medium', steppedDownFrom: 'claude-sonnet-5-5-high', steppedDownReason: 'effort:low' }
  );
  assert.deepEqual(
    selectAgyModelForTask('claude-opus-5-5-medium', '**X-1:** test', { fiveHourPct: 10 }, { autoStepDown: true }),
    { model: 'claude-sonnet-5-5-high', steppedDownFrom: 'claude-opus-5-5-medium', steppedDownReason: 'low-quota' }
  );
  assert.deepEqual(
    selectAgyModelForTask('claude-sonnet-5-5-medium', '**X-1 [effort:low]:** test', { fiveHourPct: 10 }, { autoStepDown: true }),
    { model: 'claude-sonnet-5-5-medium', steppedDownFrom: null, steppedDownReason: null }
  );
  assert.deepEqual(
    selectAgyModelForTask('gemini-pro-orchestrator-neon', '**X-1 [model:opus] [effort:low]:** test', { fiveHourPct: 80 }, {}),
    { model: 'gemini-pro-orchestrator-neon', steppedDownFrom: null, steppedDownReason: null }
  );
  assert.deepEqual(
    selectAgyModelForTask('gemini-pro-orchestrator-neon', '**X-1 [effort:low]:** test', { fiveHourPct: 80 }, { features: { effortRouting: false } }),
    { model: 'gemini-pro-orchestrator-neon', steppedDownFrom: null, steppedDownReason: null }
  );

  assert.match(buildWarmVerifyHint('verify-layout-fit.mjs 5191 /projects', defaults), /safe-server\.mjs/);
  assert.equal(buildWarmVerifyHint('verify-layout-fit.mjs 5191 /projects', toggled), '');
  assert.equal(extractPreviewRoute('Done-check (`verify-layout-fit.mjs 5191 /projects`).'), '/projects');
  assert.equal(extractPreviewRoute('Redesign `/goals` (`apps/hub/...`).'), '/goals');
  assert.equal(extractPreviewRoute('Redesign `/projects/[id]`'), '/projects');
});

test('autoRestartHub pulls origin/main and spawns restart-hub.ps1 detached', async () => {
  const { resolveFeatures, syncAndRestartHubBestEffort } = await import('./runner.mjs');
  assert.equal(resolveFeatures({}).autoRestartHub, true);
  assert.equal(resolveFeatures({ features: { autoRestartHub: false } }).autoRestartHub, false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-restart-'));
  try {
    fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'scripts', 'restart-hub.ps1'), '# stub');
    const execCalls = [];
    const spawnCalls = [];
    let unreffed = false;
    const ok = syncAndRestartHubBestEffort(
      { autoPushMain: true, deliveryRepoDir: tmp },
      'TEST-1',
      (cmd, args, opts) => { execCalls.push({ cmd, args, cwd: opts.cwd }); return ''; },
      (cmd, args, opts) => { spawnCalls.push({ cmd, args, opts }); return { unref: () => { unreffed = true; } }; }
    );
    assert.equal(ok, true);
    assert.deepEqual(execCalls, [{ cmd: 'git', args: ['pull', '--ff-only', 'origin', 'main'], cwd: tmp }]);
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].cmd, 'powershell.exe');
    assert.equal(spawnCalls[0].opts.detached, true);
    assert.equal(unreffed, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('extractRouteFromFiles and runDesignPreviewBestEffort trigger for any visible UI feature', async () => {
  const { extractRouteFromFiles, runDesignPreviewBestEffort } = await import('./runner.mjs');
  assert.equal(extractRouteFromFiles(['apps/hub/src/lib/server/hydro/pc-webcam.ts']), null);
  assert.equal(extractRouteFromFiles(['apps/hub/src/routes/projects/[id]/hydro/HydroControl.svelte']), '/projects');
  assert.equal(extractRouteFromFiles(['apps/hub/src/routes/study/learn/+page.svelte']), '/study/learn');
  assert.equal(extractRouteFromFiles(['apps/hub/src/routes/+page.svelte']), '/');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-preview-'));
  try {
    fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'scripts', 'send-design-preview.mjs'), '// stub');
    const calls = [];
    const ok = runDesignPreviewBestEffort(
      { deliveryRepoDir: tmp },
      { id: 'HYDRO-WEBCAM-4', line: 'Add PC webcam controls' },
      'Added PC webcam controls in Hydro UI.',
      ['apps/hub/src/routes/projects/[id]/hydro/HydroControl.svelte'],
      (cmd, args) => { calls.push({ cmd, args }); return ''; }
    );
    assert.equal(ok, true);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].args.includes('--route'));
    assert.ok(calls[0].args.includes('/projects'));
    assert.ok(calls[0].args.includes('--port'));
    assert.ok(calls[0].args.includes('5173'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('per-task [runner:] routing and quota-blocked queue filter', async () => {
  const { taskRunnerOverride, applyTaskRunner, isNonAgyRouted } = await import('./runner.mjs');
  const { pickTask } = await import('./pick-task.mjs');
  const claudeCfg = { provider: 'agy', model: 'claude-opus-5-5-medium', maxTurns: 160, offPeakOnly: false };

  const ds = applyTaskRunner(claudeCfg, '- [ ] **API-1 [runner:deepseek]:** add endpoint');
  assert.equal(ds.provider, 'deepseek');
  assert.equal(ds.model, 'deepseek/deepseek-flash-thinking');
  assert.equal(ds.offPeakOnly, true);
  assert.equal(ds.maxTurns, 60);
  assert.equal(ds.routedFrom, 'agy/claude-opus-5-5-medium');

  assert.equal(applyTaskRunner(claudeCfg, '- [ ] **UI-1 [runner:claude]:** page'), claudeCfg);
  assert.equal(applyTaskRunner(claudeCfg, '- [ ] **UI-1:** page'), claudeCfg);
  assert.equal(applyTaskRunner(claudeCfg, '- [ ] **UI-1 [runner:gemini]:** page').model, 'gemini-pro-orchestrator-neon');
  assert.equal(taskRunnerOverride('- [ ] **UI-1 [runner:claude]:** x', { provider: 'deepseek', model: 'deepseek/deepseek-flash' }).model, 'claude-opus-5-5-medium');

  const board = [
    '- [ ] **DESIGN-SLICE-A-1 [effort:low]:** redesign',
    '- [ ] **API-1 [runner:deepseek]:** endpoint',
    '- [ ] **API-2 [runner:deepseek] (after API-1):** later'
  ].join('\n');
  assert.equal(pickTask(board).id, 'DESIGN-SLICE-A-1');
  assert.equal(pickTask(board, '', (l) => isNonAgyRouted(l, claudeCfg)).id, 'API-1');
  assert.equal(pickTask(board.replace('API-1 [runner:deepseek]', 'API-1'), '', (l) => isNonAgyRouted(l, claudeCfg)), null);
});

test('runner per-repo lock: unrelated repos lock independently', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-repo-lock-'));
  try {
    const cfgA = path.join(root, 'a.json');
    const cfgB = path.join(root, 'b.json');
    const repoA = path.join(root, 'repo-a');
    const repoB = path.join(root, 'repo-b');
    const a = acquireRunnerRepoLock({ configPath: cfgA, cfg: { repoDir: repoA, runId: randomUUID() }, now: () => 1000 });
    const b = acquireRunnerRepoLock({ configPath: cfgB, cfg: { repoDir: repoB, runId: randomUUID() }, now: () => 2000 });
    assert.notEqual(a.repoKey, b.repoKey);
    assert.equal(repoRunLockKey(repoA), a.repoKey);
    assert.ok(fs.existsSync(a.file));
    assert.ok(fs.existsSync(b.file));
    assert.ok(releaseRunnerRepoLock(a));
    assert.ok(releaseRunnerRepoLock(b));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('runner per-repo lock: same-repo collision is blocked, stale PID recovers', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-repo-lock-collision-'));
  try {
    const cfg = path.join(root, 'config.json');
    const repoDir = path.join(root, 'repo');
    const ownerRun = randomUUID();
    const first = acquireRunnerRepoLock({ configPath: cfg, cfg: { repoDir, runId: ownerRun } });
    assert.throws(
      () => acquireRunnerRepoLock({ configPath: cfg, cfg: { repoDir, runId: randomUUID() }, isAlive: () => true }),
      /Another run is already using this repository/
    );
    // A lock left behind by a dead process is recovered by the next run.
    fs.writeFileSync(first.file, JSON.stringify({ ...first, pid: 999999, runId: randomUUID(), acquiredAt: new Date(0).toISOString() }));
    const recovered = acquireRunnerRepoLock({ configPath: cfg, cfg: { repoDir, runId: randomUUID() }, isAlive: () => false, now: () => 5000 });
    assert.equal(recovered.pid, process.pid);
    assert.equal(recovered.acquiredAt, new Date(5000).toISOString());
    assert.ok(releaseRunnerRepoLock(recovered));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('runner per-repo lock: Hub-launched run reuses its own runId lock and updates the PID', () => {
  const settings = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-repo-lock-hub-'));
  try {
    const runId = randomUUID();
    const configPath = path.join(settings, 'agent-runs', runId, 'config.json');
    const repoDir = path.join(settings, 'repo');
    const info = resolveRunnerRunLock(configPath, { repoDir });
    assert.equal(info.runId, runId);
    assert.equal(info.lockDir, path.join(settings, 'agent-run-locks'));
    assert.equal(info.file, path.join(settings, 'agent-run-locks', repoRunLockKey(repoDir) + '.json'));
    fs.mkdirSync(info.lockDir, { recursive: true });
    const hubLock = { repoDir: path.resolve(repoDir), repoKey: info.repoKey, runId, pid: process.pid, acquiredAt: new Date(1000).toISOString() };
    fs.writeFileSync(info.file, JSON.stringify(hubLock));
    const acquired = acquireRunnerRepoLock({ configPath, cfg: { repoDir }, pid: process.pid, isAlive: () => true, now: () => 9000 });
    assert.equal(acquired.runId, runId);
    assert.equal(JSON.parse(fs.readFileSync(info.file, 'utf8')).acquiredAt, new Date(9000).toISOString());
    const updated = updateRunnerRepoLock(acquired, 4242, () => 10000);
    assert.equal(updated.pid, 4242);
    assert.equal(JSON.parse(fs.readFileSync(info.file, 'utf8')).pid, 4242);
    // The default Hub run (config at <settings>/hub-agent.json) uses runId 'default'.
    const defaultInfo = resolveRunnerRunLock(path.join(settings, 'hub-agent.json'), { repoDir });
    assert.equal(defaultInfo.runId, 'default');
    assert.equal(defaultInfo.lockDir, path.join(settings, 'agent-run-locks'));
  } finally { fs.rmSync(settings, { recursive: true, force: true }); }
});

test('runner per-repo lock: release and update never touch another run lock', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-repo-lock-owner-'));
  try {
    const cfg = path.join(root, 'config.json');
    const repoDir = path.join(root, 'repo');
    const ours = acquireRunnerRepoLock({ configPath: cfg, cfg: { repoDir, runId: randomUUID() } });
    assert.equal(releaseRunnerRepoLock(ours, randomUUID()), false);
    assert.ok(fs.existsSync(ours.file));
    const other = { ...ours, runId: randomUUID() };
    fs.writeFileSync(ours.file, JSON.stringify(other));
    assert.equal(releaseRunnerRepoLock(ours), false);
    assert.throws(() => updateRunnerRepoLock(ours, 555), /no longer held by this run/);
    assert.ok(fs.existsSync(ours.file));
    assert.equal(JSON.parse(fs.readFileSync(ours.file, 'utf8')).runId, other.runId);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
