#!/usr/bin/env node
// hub-agent runner: one fresh `opencode run` session per BOARD task.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { costUsd } from './pricing.mjs';
import { isPeak } from './schedule.mjs';
import { decide } from './caps.mjs';
import { pickTask } from './pick-task.mjs';
import { makeBreaker } from './breaker.mjs';
import { harvestTaskContext, formatHarvestMap, runLocalScout } from './scout.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

function execHidden(command, args, options = {}) {
  return execFileSync(command, args, { ...options, windowsHide: true });
}

export function resolvePnpmCommand(platform = process.platform, appData = process.env.APPDATA, home = os.homedir()) {
  if (platform !== 'win32') return 'pnpm';
  const roaming = appData || path.join(home, 'AppData', 'Roaming');
  const executable = path.join(roaming, 'npm', 'node_modules', 'pnpm', 'pnpm.exe');
  return fs.existsSync(executable) ? executable : 'pnpm';
}

export function commandFailureDetails(error) {
  const failure = error && typeof error === 'object' ? error : {};
  const text = (value) => Buffer.isBuffer(value) ? value.toString() : String(value ?? '');
  const output = [text(failure.stdout), text(failure.stderr)].filter(Boolean).join('\n').slice(-4000);
  return {
    exitCode: typeof failure.status === 'number' ? failure.status : null,
    errorCode: typeof failure.code === 'string' ? failure.code : null,
    signal: typeof failure.signal === 'string' ? failure.signal : null,
    output
  };
}

export function parseArgs(argv) {
  const a = { dryRun: false, stop: false, recoverDelivery: false, config: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') a.dryRun = true;
    else if (argv[i] === '--stop') a.stop = true;
    else if (argv[i] === '--recover-delivery') a.recoverDelivery = true;
    else if (argv[i] === '--config') a.config = argv[++i];
  }
  return a;
}

export function loadConfig(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }

// Per-repository run lock, matching the Hub's apps/hub/src/lib/server/repo-run-lock.ts.
// Locks live in <settings>/agent-run-locks/<sha256(repo path).json>. A Hub-launched
// run's config is either <settings>/hub-agent.json (runId 'default') or
// <settings>/agent-runs/<runId>/config.json (also hub-agent-runs/), so its lock
// directory and runId can be derived from the config path without extra flags.
const RUN_ID_RE = /^[0-9a-f-]{36}$/i;

export function repoRunLockKey(repoDir) {
  return createHash('sha256').update(path.resolve(repoDir).toLowerCase()).digest('hex');
}

function defaultLockPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

function readRunLockFile(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof raw.repoDir !== 'string' || typeof raw.repoKey !== 'string'
      || typeof raw.runId !== 'string' || !Number.isInteger(raw.pid) || typeof raw.acquiredAt !== 'string') return null;
    return raw;
  } catch { return null; }
}

export function resolveRunnerRunLock(configPath, cfg = {}) {
  const configAbs = path.resolve(configPath);
  const configDir = path.dirname(configAbs);
  const parentName = path.basename(path.dirname(configDir)).toLowerCase();
  const dirRunId = path.basename(configDir);
  const hubRunDir = (parentName === 'agent-runs' || parentName === 'hub-agent-runs') && RUN_ID_RE.test(dirRunId);
  const runId = typeof cfg.runId === 'string' && cfg.runId ? cfg.runId : (hubRunDir ? dirRunId : 'default');
  if (runId !== 'default' && !RUN_ID_RE.test(runId)) throw new Error('The run ID is invalid.');
  const settingsDir = hubRunDir ? path.dirname(path.dirname(configDir)) : configDir;
  const lockDir = cfg.runLockDir ? path.resolve(cfg.runLockDir) : path.join(settingsDir, 'agent-run-locks');
  const repoDir = path.resolve(cfg.repoDir);
  return { lockDir, runId, repoDir, repoKey: repoRunLockKey(repoDir), file: path.join(lockDir, `${repoRunLockKey(repoDir)}.json`) };
}

/** Create the lock for this run, reuse our own Hub-created lock (updating the PID), or refuse if another live run owns it. */
export function acquireRunnerRepoLock({ configPath, cfg, pid = process.pid, isAlive = defaultLockPidAlive, now = Date.now }) {
  if (!cfg?.repoDir) throw new Error('A repository directory is required to lock a run.');
  if (!Number.isInteger(pid) || pid <= 0) throw new Error('A process ID is required to lock a repository for a run.');
  const info = resolveRunnerRunLock(configPath, cfg);
  fs.mkdirSync(info.lockDir, { recursive: true });
  const lock = { repoDir: info.repoDir, repoKey: info.repoKey, runId: info.runId, pid, acquiredAt: new Date(now()).toISOString() };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(info.file, 'wx');
      try { fs.writeFileSync(fd, JSON.stringify(lock)); } finally { fs.closeSync(fd); }
      return { ...lock, file: info.file, lockDir: info.lockDir };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const existing = readRunLockFile(info.file);
      if (existing && existing.runId === info.runId) {
        if (isAlive(pid)) {
          // Hub created the lock for this run with the bootstrap PID; take it over cleanly.
          fs.writeFileSync(info.file, JSON.stringify(lock));
          return { ...lock, file: info.file, lockDir: info.lockDir };
        }
      } else if (existing && isAlive(existing.pid)) {
        throw new Error(`Another run is already using this repository (run ${existing.runId}).`);
      }
      try { fs.rmSync(info.file, { force: true }); } catch { /* retry the exclusive create */ }
    }
  }
  throw new Error('Could not lock this repository for a run.');
}

/** Move our lock to the current PID (keeps ownership). */
export function updateRunnerRepoLock(lock, pid = process.pid, now = Date.now) {
  if (!lock?.file) throw new Error('No repository run lock is held.');
  const existing = readRunLockFile(lock.file);
  if (!existing || existing.runId !== lock.runId) throw new Error('The repository run lock is no longer held by this run.');
  const next = { ...existing, pid, acquiredAt: new Date(now()).toISOString() };
  fs.writeFileSync(lock.file, JSON.stringify(next));
  return next;
}

/** Release only a lock still owned by this run; another run's lock is never removed. */
export function releaseRunnerRepoLock(lock, runId = lock?.runId) {
  if (!lock?.file) return false;
  const existing = readRunLockFile(lock.file);
  if (existing && runId && existing.runId !== runId) return false;
  if (!existing && !fs.existsSync(lock.file)) return false;
  try { fs.rmSync(lock.file, { force: true }); return true; } catch { return false; }
}

function installRunLockCleanup(lock) {
  process.once('exit', () => { try { releaseRunnerRepoLock(lock); } catch { /* best effort */ } });
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    process.once(signal, () => {
      try { releaseRunnerRepoLock(lock); } catch { /* best effort */ }
      process.exit(code);
    });
  }
}

export function buildPrompt(tpl, repo, taskLine, scoutBrief = '') {
  const taskBlock = scoutBrief ? `${taskLine.trim()}\n\n${scoutBrief.trim()}` : taskLine.trim();
  return tpl.replace('{{REPO}}', repo).replace('{{TASK}}', taskBlock);
}

export function selectOpenCodeModel(cfg, taskLine = '') {
  const baseModel = cfg?.model || 'deepseek/deepseek-flash-thinking';
  if (cfg?.provider !== 'deepseek') return baseModel;
  const line = String(taskLine || '');
  const proModel = cfg?.proModel || 'deepseek/pro-low';
  if (/\[model:(?:pro|opus)\]/i.test(line)) return proModel;
  if (/\[effort:high\]/i.test(line) && !/\[model:(?:flash|haiku|sonnet)\]/i.test(line)) return proModel;
  return baseModel;
}

// Sum token usage from `opencode run --format json` output (one JSON event per line).
// In OpenCode step_finish, part.tokens.input is uncached (cache-miss) input, separate from cache.read/write,
// and part.tokens.reasoning is separate from part.tokens.output.
export function parseUsage(out) {
  const u = { input: 0, inputMiss: 0, output: 0, visibleOutput: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, steps: 0, reportedCostUsd: 0 };
  let lastText = '';
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    let ev; try { ev = JSON.parse(line); } catch { continue; }
    const part = ev.part || ev;
    const t = part.tokens;
    if (t && typeof t === 'object' && (part.type === 'step-finish' || part.type === 'step_finish' || ev.type === 'step_finish')) {
      const miss = Number(t.input) || 0;
      const vis = Number(t.output) || 0;
      const reas = Number(t.reasoning) || 0;
      const cr = Number(t.cache?.read) || 0;
      const cw = Number(t.cache?.write) || 0;
      u.input += miss;
      u.inputMiss += miss;
      u.visibleOutput += vis;
      u.reasoning += reas;
      u.output += vis + reas;
      u.cacheRead += cr;
      u.cacheWrite += cw;
      u.reportedCostUsd += Number(part.cost) || 0;
      u.steps++;
    }
    if (part.type === 'text' && part.text) lastText = part.text;
  }
  const lesson = lastText.trim().split(/\r?\n/).filter(Boolean).pop() || '';
  return { ...u, lesson: lesson.slice(0, 240) };
}

// Parse `copilot -p ... --output-format json` JSONL: assistant events carry "model", last line is the result event.
export function parseCopilotUsage(out) {
  const r = { premiumRequests: 0, model: '', linesAdded: 0, linesRemoved: 0, filesModified: [], exitCode: null };
  let lastText = '';
  for (const line of String(out).split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    let ev; try { ev = JSON.parse(line); } catch { continue; }
    if (typeof ev.model === 'string' && ev.model) r.model = ev.model;
    else if (typeof ev.data?.model === 'string' && ev.data.model) r.model = ev.data.model;
    const txt = ev.data?.content || ev.message?.content || ev.part?.text || ev.text;
    if (typeof txt === 'string' && txt.trim()) lastText = txt;
    if (ev.type === 'result') {
      r.exitCode = ev.exitCode ?? null;
      const u = ev.usage || {};
      r.premiumRequests = u.premiumRequests || 0;
      r.linesAdded = u.codeChanges?.linesAdded || 0; r.linesRemoved = u.codeChanges?.linesRemoved || 0;
      r.filesModified = u.codeChanges?.filesModified || [];
      if (typeof ev.result === 'string' && ev.result.trim()) lastText = ev.result;
    }
  }
  const lesson = lastText.trim().split(/\r?\n/).filter(Boolean).pop() || '';
  if (lesson) r.lesson = lesson.slice(0, 240);
  return r;
}

export function resolveAgyCommand(platform = process.platform, localAppData = process.env.LOCALAPPDATA, home = os.homedir()) {
  if (platform === 'win32') {
    const candidate = path.join(localAppData || path.join(home, 'AppData', 'Local'), 'agy', 'bin', 'agy.exe');
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'agy';
}

export function parseAgyUsageQuota(rawJson, model = '') {
  const data = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  const groups = Array.isArray(data?.command?.data?.groups) ? data.command.data.groups : [];
  const wants3p = /^(claude|gpt)/i.test(String(model || '').trim());
  const group = groups.find((g) => (wants3p ? /claude|gpt/i : /gemini/i).test(String(g?.name || ''))) || groups[0];
  const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
  const b5 = buckets.find((b) => b?.window === '5h');
  const bw = buckets.find((b) => b?.window === 'weekly');
  const toPct = (b) => {
    const f = Number(b?.remaining_fraction);
    return Number.isFinite(f) ? Math.round(f * 1000) / 10 : 100;
  };
  return {
    group: group?.name || (wants3p ? 'Claude and GPT models' : 'Gemini Models'),
    fiveHourPct: toPct(b5),
    weeklyPct: toPct(bw),
    fiveHourReset: b5?.reset_time || null,
    weeklyReset: bw?.reset_time || null
  };
}

export function parseAgyUsage(out) {
  let sessionId = '';
  let model = '';
  let status = '';
  let stepCount = 0;
  let lastText = '';
  let finalResult = null;
  for (const line of String(out || '').split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    let ev; try { ev = JSON.parse(line); } catch { continue; }
    if (!sessionId && typeof ev.conversation_id === 'string' && ev.conversation_id) sessionId = ev.conversation_id;
    if (ev.event === 'init') {
      if (typeof ev.init?.model === 'string' && ev.init.model) model = ev.init.model;
    } else if (ev.event === 'step_update' && ev.step_update) {
      const su = ev.step_update;
      if (su.state === 'DONE' && su.step_type === 'agent_response') stepCount++;
      if (typeof su.text_delta === 'string' && su.text_delta.trim()) lastText += su.text_delta;
    } else if (ev.event === 'result' && ev.result) {
      finalResult = ev.result;
      status = String(ev.result.status || '');
      if (typeof ev.result.response === 'string' && ev.result.response.trim()) lastText = ev.result.response;
    }
  }
  const u = finalResult?.usage || {};
  const input_tokens = Number(u.input_tokens) || 0;
  const output_tokens = Number(u.output_tokens) || 0;
  const thinking_tokens = Number(u.thinking_tokens) || 0;
  const cache_read_tokens = Number(u.cache_read_tokens) || 0;
  const inputMiss = input_tokens;
  const visibleOutput = Math.max(0, output_tokens - thinking_tokens);
  const steps = Math.max(stepCount, Number(finalResult?.num_turns) || 0) || 1;
  const lesson = lastText.trim().split(/\r?\n/).filter(Boolean).pop() || '';
  return {
    input: inputMiss,
    inputMiss,
    output: output_tokens,
    visibleOutput,
    reasoning: thinking_tokens,
    cacheRead: cache_read_tokens,
    cacheWrite: 0,
    steps,
    lesson: lesson.slice(0, 240),
    sessionId,
    model,
    status,
    input_tokens,
    output_tokens,
    thinking_tokens,
    cache_read_tokens
  };
}

export function inferThinkingMode(provider, model, cfg = {}) {
  if (cfg.thinking === 'off' || cfg.thinking === false) return 'off';
  if (typeof cfg.thinking === 'string' && cfg.thinking) return cfg.thinking;
  const m = String(model || '').toLowerCase();
  if (provider === 'agy') {
    if (m.endsWith('-xhigh')) return 'xhigh';
    if (m.endsWith('-high')) return 'high';
    if (m.endsWith('-medium')) return 'medium';
    if (m.endsWith('-low')) return 'low';
    return 'unknown';
  }
  if (provider === 'copilot' || provider === 'copilot-cli') return 'unknown';
  if (m.includes('pro-high') || m.includes('high')) return 'high';
  if (m.includes('pro-low') || m.includes('v4-pro')) return 'low';
  if (m.includes('flash') && (m.includes('thinking') || m.includes('reason'))) return 'on';
  if (m.includes('flash') || m.includes('non-thinking') || m.includes('no-thinking')) return 'off';
  return 'unknown';
}

export function computeRunMetrics({ tokens, steps = 0, durationMs = 0, costUsdValue = 0, costYen = 0, diffFiles = 0, diffLines = 0 }) {
  const inputMiss = Number(tokens?.inputMiss ?? tokens?.in ?? 0) || 0;
  const cacheRead = Number(tokens?.cacheRead ?? 0) || 0;
  const cacheWrite = Number(tokens?.cacheWrite ?? 0) || 0;
  const out = Number(tokens?.out ?? 0) || 0;
  const reasoning = Number(tokens?.reasoning ?? 0) || 0;
  const cacheDenom = cacheRead + inputMiss + cacheWrite;
  const cacheHitPct = cacheDenom > 0 ? Math.round((cacheRead / cacheDenom) * 1000) / 10 : 0;
  const reasoningPct = out > 0 ? Math.round((reasoning / out) * 1000) / 10 : 0;
  const roundedUsd = Math.round((Number(costUsdValue) || 0) * 1e6) / 1e6;
  const roundedYen = Math.round((Number(costYen) || 0) * 100) / 100;
  return {
    cacheHitPct,
    reasoningPct,
    steps: Number(steps) || 0,
    durationMs: Number(durationMs) || 0,
    diffFiles: Number(diffFiles) || 0,
    diffLines: Number(diffLines) || 0,
    costUsd: roundedUsd,
    costYen: roundedYen,
    costPerStepUsd: steps > 0 ? Math.round((roundedUsd / steps) * 1e6) / 1e6 : null,
    tokensPerDiffLine: diffLines > 0 ? Math.round(((inputMiss + out) / diffLines) * 10) / 10 : null
  };
}

export function commitDiffStats(repoDir, commit) {
  if (!commit) return { diffFiles: 0, diffLines: 0 };
  try {
    const out = execHidden('git', ['diff-tree', '--no-commit-id', '--numstat', '-r', commit], { cwd: repoDir, encoding: 'utf8' }).trim();
    let diffFiles = 0;
    let diffLines = 0;
    for (const line of out.split(/\r?\n/)) {
      if (!line) continue;
      const parts = line.split('\t');
      if (parts.length < 3 || parts[2] === 'BOARD.md') continue;
      diffFiles++;
      const added = Number(parts[0]);
      const removed = Number(parts[1]);
      if (Number.isFinite(added)) diffLines += added;
      if (Number.isFinite(removed)) diffLines += removed;
    }
    return { diffFiles, diffLines };
  } catch {
    return { diffFiles: 0, diffLines: 0 };
  }
}

export function parseCopilotUsageSnapshot(value) {
  let data = value;
  if (typeof value === 'string') {
    try { data = JSON.parse(value); } catch { return null; }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const nano = Number(data.totalNanoAiu);
  const premiumRequestCost = Number(data.totalPremiumRequestCost);
  return {
    aiCredits: Number.isFinite(nano) && nano >= 0 ? nano / 1_000_000_000 : 0,
    premiumRequestCost: Number.isFinite(premiumRequestCost) && premiumRequestCost >= 0 ? premiumRequestCost : 0
  };
}

export function isTransientFailure(text) {
  return /\b(?:429|502|503|504|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|rate[\s_-]?limit|timeout)\b/i.test(String(text || ''));
}

const AGY_HEAVY_MODELS = new Set([
  'gemini-pro-orchestrator-neon', 'gemini-4-neon-high',
  'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high', 'claude-sonnet-5-5-high'
]);

const isClaudeFamily = (m) => /^(claude|gpt)/i.test(String(m || '').trim());

const CLAUDE_STEP_DOWN = {
  'claude-opus-5-5-high': 'claude-sonnet-5-5-high',
  'claude-opus-5-5-medium': 'claude-sonnet-5-5-high',
  'claude-opus-5-5-low': 'claude-sonnet-5-5-medium',
  'claude-sonnet-5-5-high': 'claude-sonnet-5-5-medium'
};

/**
 * Per-task provider routing from a BOARD tag: `[runner:deepseek]` (backend grinding, cheap),
 * `[runner:claude]` / `[runner:gemini]` (agy). Returns config overrides or null.
 */
export function taskRunnerOverride(taskLine = '', cfg = {}) {
  const m = String(taskLine).match(/\[runner:(deepseek|claude|gemini)\]/i);
  if (!m) return null;
  const kind = m[1].toLowerCase();
  if (kind === 'deepseek') {
    return { provider: 'deepseek', model: cfg.deepseekModel || 'deepseek/deepseek-flash-thinking', smallModel: 'deepseek/deepseek-flash', offPeakOnly: true, maxTurns: Number(cfg.deepseekMaxTurns) || 60, experiment: cfg.deepseekExperiment || 'deepseek-flash-v1' };
  }
  const wantClaude = kind === 'claude';
  const sameFamily = cfg.provider === 'agy' && isClaudeFamily(cfg.model) === wantClaude;
  if (sameFamily) return { provider: 'agy', model: cfg.model };
  return wantClaude
    ? { provider: 'agy', model: cfg.claudeModel || 'claude-opus-5-5-medium', smallModel: 'claude-sonnet-5-5-low', experiment: 'agy-claude-v1' }
    : { provider: 'agy', model: cfg.geminiModel || 'gemini-pro-orchestrator-neon', smallModel: 'gemini-4-hydrogen-low', experiment: 'agy-gemini-v1' };
}

export function applyTaskRunner(cfg, taskLine = '') {
  const o = taskRunnerOverride(taskLine, cfg);
  if (!o || (o.provider === cfg.provider && o.model === cfg.model)) return cfg;
  return { ...cfg, ...o, routedFrom: `${cfg.provider}/${cfg.model}` };
}

/** True when the task line is routed off agy (so it can still run while agy quota is low). */
export function isNonAgyRouted(taskLine = '', cfg = {}) {
  const o = taskRunnerOverride(taskLine, cfg);
  return Boolean(o && o.provider !== 'agy');
}

/** Lighter model in the SAME quota group (never step a Claude run onto Gemini quota or vice versa). */
export function agyStepDownModel(model, cfg = {}, key = 'stepDownModel') {
  const wanted = cfg?.[key] || (key === 'lowEffortModel' ? cfg?.stepDownModel : '');
  if (wanted && isClaudeFamily(wanted) === isClaudeFamily(model)) return wanted;
  return isClaudeFamily(model) ? (CLAUDE_STEP_DOWN[model] || 'claude-sonnet-5-5-medium') : 'gemini-4-carbon-medium';
}

export function selectAgyModelForQuota(model, quota, cfg = {}) {
  if (cfg?.autoStepDown !== true || !quota || typeof quota.fiveHourPct !== 'number') {
    return { model, steppedDownFrom: null };
  }
  const threshold = Number(cfg.stepDownFiveHourPct ?? 20) || 20;
  if (AGY_HEAVY_MODELS.has(model) && quota.fiveHourPct < threshold) {
    return { model: agyStepDownModel(model, cfg), steppedDownFrom: model };
  }
  return { model, steppedDownFrom: null };
}

export const DEFAULT_FEATURES = {
  effortRouting: true,
  warmVerifyHint: true,
  designPreviewHook: true,
  autoRestartHub: true,
  skipBlockingReview: true,
  gitLockRetry: true,
  idleTimeoutRetry: true
};

export function resolveFeatures(cfg = {}) {
  const raw = cfg?.features && typeof cfg.features === 'object' ? cfg.features : {};
  const out = {};
  for (const [k, def] of Object.entries(DEFAULT_FEATURES)) {
    out[k] = typeof raw[k] === 'boolean' ? raw[k] : def;
  }
  return out;
}

export function selectAgyModelForTask(model, taskLine = '', quota = null, cfg = {}) {
  const features = resolveFeatures(cfg);
  if (/\[model:[^\]]+\]/i.test(taskLine)) {
    return { model, steppedDownFrom: null, steppedDownReason: null };
  }
  if (features.effortRouting && /\[effort:low\]/i.test(taskLine) && AGY_HEAVY_MODELS.has(model)) {
    return {
      model: agyStepDownModel(model, cfg, 'lowEffortModel'),
      steppedDownFrom: model,
      steppedDownReason: 'effort:low'
    };
  }
  const byQuota = selectAgyModelForQuota(model, quota, cfg);
  return {
    ...byQuota,
    steppedDownReason: byQuota.steppedDownFrom ? 'low-quota' : null
  };
}

export function buildWarmVerifyHint(taskLine = '', features = DEFAULT_FEATURES) {
  if (!features?.warmVerifyHint || !/verify-layout-fit\.mjs/i.test(taskLine)) return '';
  return '\n\nToken/speed note: Batch your CSS/Svelte edits first, then run `safe-server.mjs --port 5191 --build` + `verify-layout-fit.mjs` once for final verification (always stop the temporary server before exiting).';
}

export function extractPreviewRoute(taskLine = '') {
  const verifyMatch = String(taskLine).match(/verify-layout-fit\.mjs\s+\d+\s+(\/[^\s)`'"]+)/i);
  const raw = verifyMatch?.[1] || String(taskLine).match(/`(\/[^`\s]+)`/)?.[1] || '/';
  return raw.replace(/\/\[[^\]]+\].*$/, '') || '/';
}

export function extractRouteFromFiles(files = []) {
  for (const rawFile of files) {
    const norm = String(rawFile || '').replace(/\\/g, '/');
    const m = norm.match(/^apps\/hub\/src\/routes\/(.*)\/[^/]+\.svelte$/);
    const rootMatch = norm.match(/^apps\/hub\/src\/routes\/\+page\.svelte$/);
    if (rootMatch) return '/';
    if (!m) continue;
    const segs = m[1].split('/').filter((seg) => seg && !seg.startsWith('('));
    const dynIdx = segs.findIndex((seg) => seg.startsWith('['));
    const kept = dynIdx >= 0 ? segs.slice(0, dynIdx) : segs;
    return kept.length ? `/${kept.join('/')}` : '/';
  }
  return null;
}

export function runDesignPreviewBestEffort(cfg, task, summary = '', changedFiles = [], execFn = execHidden) {
  const isSlice = /^DESIGN-SLICE-/i.test(task?.id || '');
  const fileRoute = extractRouteFromFiles(changedFiles);
  if (!isSlice && !fileRoute) return false;
  const repoRoot = cfg.deliveryRepoDir || cfg.repoDir;
  const script = path.join(repoRoot, 'scripts', 'send-design-preview.mjs');
  if (!fs.existsSync(script)) return false;
  const route = isSlice ? extractPreviewRoute(task.line) : fileRoute;
  const cleanSummary = String(summary || task.line || '')
    .replace(/\*\*/g, '')
    .replace(/`+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
  try {
    execFn(process.execPath, [script, '--task', task.id, '--route', route, '--port', '5173', '--summary', cleanSummary], {
      cwd: repoRoot,
      stdio: 'pipe',
      timeout: 45_000
    });
    return true;
  } catch (error) {
    console.warn(`[preview] ${task.id} Telegram preview failed (non-fatal): ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

export function syncAndRestartHubBestEffort(cfg, taskId, execFn = execHidden, spawnFn = spawn) {
  const deliveryDir = cfg?.deliveryRepoDir;
  if (!cfg?.autoPushMain || !deliveryDir) return false;
  const restartScript = path.join(deliveryDir, 'scripts', 'restart-hub.ps1');
  if (!fs.existsSync(restartScript)) return false;
  try {
    withGitLockRetry(() => execFn('git', ['pull', '--ff-only', 'origin', 'main'], {
      cwd: deliveryDir,
      stdio: 'pipe',
      timeout: 30_000
    }), { cwd: deliveryDir });
  } catch (error) {
    console.warn(`[hub-restart] git pull --ff-only skipped after ${taskId}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
  try {
    const child = spawnFn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', restartScript], {
      cwd: deliveryDir,
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    if (typeof child?.unref === 'function') child.unref();
    console.log(`[hub-restart] Pulled main and triggered restart-hub.ps1 after ${taskId}.`);
    return true;
  } catch (error) {
    console.warn(`[hub-restart] Could not spawn restart-hub.ps1 after ${taskId}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

export function shouldRetryTransientFailure({ transient, attempt, maxRetries, stopFileExists }) {
  return Boolean(transient && !stopFileExists && attempt < maxRetries);
}

export function createSessionGovernor({
  provider = 'deepseek',
  model = '',
  caps = {},
  yenPerUsd = 150,
  maxTurns = 24,
  maxRepeatErrors = 3,
  maxSessionMs = 20 * 60_000,
  maxIdleMs = 5 * 60_000,
  offPeak = true,
  price = null,
  startedAt = Date.now(),
  onStep = null
} = {}) {
  const state = {
    steps: 0,
    inputMiss: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    costUsd: 0,
    yen: 0,
    lastErrorSig: '',
    repeatErrors: 0,
    aborted: null
  };
  const abort = (failureStage, reason, status = 'halted') => {
    if (!state.aborted) state.aborted = { failureStage, reason, status };
    return state.aborted;
  };
  const checkWatchdog = (now = Date.now(), lastActivityAt = startedAt) => {
    if (state.aborted) return state.aborted;
    if (maxSessionMs > 0 && now - startedAt >= maxSessionMs) {
      return abort('loop-breaker', `Session duration cap reached (${Math.round(maxSessionMs / 60_000)} min).`);
    }
    if (maxIdleMs > 0 && now - lastActivityAt >= maxIdleMs) {
      return abort('loop-breaker', `Session idle timeout reached (no output for ${Math.round(maxIdleMs / 60_000)} min).`);
    }
    return null;
  };
  return {
    get state() { return state; },
    checkWatchdog,
    feedLine(line, now = Date.now()) {
      const expired = checkWatchdog(now, now);
      if (expired) return expired;
      if (!line || !String(line).trim().startsWith('{')) return null;
      let ev;
      try { ev = JSON.parse(line); } catch { return null; }
      const part = ev.part || ev;
      const errText = part?.state?.error || ev.error?.message || ev.error || (part?.is_error ? part?.content : '');
      if (errText && (part?.state?.status === 'error' || ev.type === 'error' || part?.is_error)) {
        const sig = String(errText).replace(/\s+/g, ' ').trim().slice(0, 140);
        if (sig && sig === state.lastErrorSig) state.repeatErrors++;
        else { state.lastErrorSig = sig; state.repeatErrors = 1; }
        if (maxRepeatErrors > 0 && state.repeatErrors >= maxRepeatErrors) {
          return abort('loop-breaker', `Low-gain loop detected: repeated error ${state.repeatErrors} times (${sig.slice(0, 80)}).`);
        }
      } else if (part?.type === 'tool-result' || part?.state?.status === 'completed') {
        state.lastErrorSig = '';
        state.repeatErrors = 0;
      }
      const t = part.tokens;
      if (ev.event === 'step_update' && ev.step_update?.state === 'DONE' && ev.step_update?.step_type === 'agent_response') {
        state.steps++;
        const su = ev.step_update.usage || {};
        const inTok = Number(su.input_tokens) || 0;
        const cr = Number(su.cache_read_tokens) || 0;
        state.inputMiss += inTok;
        state.cacheRead += cr;
        state.output += Number(su.output_tokens) || 0;
        state.reasoning += Number(su.thinking_tokens) || 0;
        onStep?.(state);
        if (maxTurns > 0 && state.steps >= maxTurns) {
          return abort('loop-breaker', `Turn cap reached (${state.steps}/${maxTurns} steps).`);
        }
      }
      if (t && typeof t === 'object' && (part.type === 'step-finish' || part.type === 'step_finish' || ev.type === 'step_finish')) {
        state.steps++;
        state.inputMiss += Number(t.input) || 0;
        state.cacheRead += Number(t.cache?.read) || 0;
        state.cacheWrite += Number(t.cache?.write) || 0;
        const vis = Number(t.output) || 0;
        const reas = Number(t.reasoning) || 0;
        state.reasoning += reas;
        state.output += vis + reas;
        state.costUsd = costUsd({
          provider,
          model,
          inputMiss: state.inputMiss,
          cacheRead: state.cacheRead,
          cacheWrite: state.cacheWrite,
          output: state.output,
          reasoning: state.reasoning,
          offPeak,
          price
        });
        state.yen = state.costUsd * yenPerUsd;
        onStep?.(state);
        if (caps?.perTask > 0 && state.yen >= caps.perTask) {
          return abort('budget', `perTask cap ${caps.perTask} yen reached mid-session (${Math.round(state.yen)} yen); raise cap or stop.`, 'paused');
        }
        if (maxTurns > 0 && state.steps >= maxTurns) {
          return abort('loop-breaker', `Turn cap reached (${state.steps}/${maxTurns} steps).`);
        }
      }
      return null;
    }
  };
}

function readEnvOrRegistry(name, env = process.env, allowRegistry = env === process.env) {
  if (env[name]) return env[name];
  if (!allowRegistry || process.platform !== 'win32') return '';
  try {
    return execHidden('reg', ['query', 'HKCU\\Environment', '/v', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .match(/REG_\w+\s+(.+)/)?.[1].trim() ?? '';
  } catch {
    return '';
  }
}

export async function preflightProviderCheck(cfg, request = fetch, env = process.env, execute = execHidden) {
  if (fs.existsSync(path.join(cfg.repoDir, 'apps', 'hub', 'package.json'))) {
    const pnpm = resolvePnpmCommand();
    execute(pnpm, ['--version'], { cwd: cfg.repoDir, stdio: 'pipe', timeout: 10_000 });
  }
  if (cfg.provider === 'agy' && !cfg.skipQuotaCheck) {
    const raw = execute(resolveAgyCommand(), ['usage', '--json'], { cwd: cfg.repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 });
    const quota = parseAgyUsageQuota(raw, cfg.model);
    const minFiveHour = Number(cfg.minAgyFiveHourPct ?? 5) || 0;
    const minWeekly = Number(cfg.minAgyWeeklyPct ?? 5) || 0;
    const warnPct = Number(cfg.warnAgyPct ?? 15) || 0;
    if (quota.fiveHourPct < minFiveHour || quota.weeklyPct < minWeekly) {
      const err = new Error(`Antigravity quota low: 5h ${quota.fiveHourPct}% / weekly ${quota.weeklyPct}% (floor ${minFiveHour}%/${minWeekly}%).`);
      err.code = 'AGY_LOW_QUOTA';
      err.quota = quota;
      throw err;
    }
    if (quota.fiveHourPct < warnPct || quota.weeklyPct < warnPct) {
      console.warn(`[agy] Quota warning (${quota.group}): 5h ${quota.fiveHourPct}% / weekly ${quota.weeklyPct}% remaining.`);
    }
    return { agyQuota: quota };
  }
  if (cfg.provider === 'deepseek' && !cfg.skipBalanceCheck) {
    const apiKey = readEnvOrRegistry('DEEPSEEK_API_KEY', env);
    if (!apiKey) throw new Error('DEEPSEEK_API_KEY is missing.');
    const res = await request('https://api.deepseek.com/user/balance', {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10_000)
    });
    if (!res.ok) throw new Error(`DeepSeek balance check returned HTTP ${res.status}.`);
    const data = await res.json();
    const info = data?.balance_infos?.find((x) => x.currency === 'USD') ?? data?.balance_infos?.[0];
    const balance = Number(info?.total_balance);
    const minBalance = Number(cfg.minBalanceUSD ?? 0) || 0;
    if (!Number.isFinite(balance) || balance < minBalance) {
      throw new Error(`DeepSeek balance $${Number.isFinite(balance) ? balance.toFixed(2) : '?'} is below floor $${minBalance.toFixed(2)}.`);
    }
  }
}

export function killProcessTree(child, platform = process.platform, execute = execHidden) {
  if (!child?.pid) return;
  if (platform === 'win32') {
    try {
      execute('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 });
      return;
    } catch { /* fall through to direct kill */ }
  }
  try { child.kill('SIGTERM'); } catch { /* already exited */ }
}

export function collectProcessOutput(child, startedAt = Date.now(), write = (chunk) => process.stdout.write(chunk), onLine = null, { onTick = null, tickMs = 5000 } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let stderr = '';
    let lineBuf = '';
    let settled = false;
    let lastActivityAt = startedAt;
    const timer = onTick && tickMs > 0 ? setInterval(() => onTick(child, lastActivityAt, Date.now()), tickMs) : null;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearInterval(timer);
      resolve({ code, out, stderr, ms: Date.now() - startedAt });
    };
    const capture = (chunk, isStderr = false) => {
      lastActivityAt = Date.now();
      const text = chunk.toString();
      out += text;
      if (isStderr) stderr += text;
      write(text);
      if (onLine && !isStderr) {
        lineBuf += text;
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() ?? '';
        for (const line of lines) onLine(line, child);
      }
    };
    child.stdout.on('data', capture);
    child.stderr.on('data', (chunk) => capture(chunk, true));
    child.on('close', finish);
    child.on('error', () => finish(-1));
  });
}

export function hasInteractiveDesktop(platform = process.platform, env = process.env) {
  return platform === 'win32' && /^(console|rdp-tcp#\d+)$/i.test(String(env.SESSIONNAME || ''));
}

function launchWindowsTerminal(logPath, title) {
  const command = `Get-Content -LiteralPath '${logPath.replace(/'/g, "''")}' -Wait -Encoding UTF8`;
  return spawn('wt.exe', [
    '-w', 'new', 'new-tab', '--title', title,
    'powershell.exe', '-NoLogo', '-NoProfile', '-NoExit', '-Command', command
  ], { stdio: 'ignore', windowsHide: true });
}

export function createSessionConsole({
  stateDir, taskId, provider,
  platform = process.platform, env = process.env,
  launcher = launchWindowsTerminal,
  writeStdout = (chunk) => process.stdout.write(chunk)
}) {
  if (!hasInteractiveDesktop(platform, env)) return writeStdout;
  const logPath = path.join(stateDir, `session-${randomUUID()}.log`);
  const title = `Hub Agent - ${String(taskId || 'task').replace(/[\r\n]/g, ' ').slice(0, 100)}`;
  fs.writeFileSync(logPath, `Hub Agent session: ${provider} / ${taskId || '(unknown)'}\r\n`);
  let terminal;
  try {
    terminal = launcher(logPath, title);
  } catch (error) {
    console.error(`[agent console] Could not open Windows Terminal: ${error instanceof Error ? error.message : String(error)}`);
    return writeStdout;
  }
  terminal?.once?.('error', (error) => {
    console.error(`[agent console] Could not open Windows Terminal: ${error.message}`);
  });
  return (chunk) => {
    const text = String(chunk);
    fs.appendFileSync(logPath, text);
    writeStdout(text);
  };
}

/** Model for a task: DESIGN- tasks use config.designModel, else config.model (default auto). */
export function copilotModel(cfg, taskId) {
  if (/^DESIGN-/.test(taskId || '')) return cfg.designModel || 'gpt-6-luna';
  return cfg.model || 'auto';
}

function runCopilot(cfg, model, prompt, write) {
  if (process.platform === 'win32') prompt = '"' + shellSafePrompt(prompt) + '"';
  const sessionId = randomUUID();
  const usageDir = cfg.usageDir || path.resolve('.');
  fs.mkdirSync(usageDir, { recursive: true });
  const usageFile = path.join(usageDir, `copilot-usage-${sessionId}.json`);
  cfg.onCopilotSession?.(sessionId);
  const t0 = Date.now();
  const p = spawn('copilot', ['-p', prompt, '--model', model, '--session-id', sessionId, '--usage-output-file', usageFile, '--output-format', 'json', '--no-ask-user', '--allow-all'], { cwd: cfg.repoDir, stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32', windowsHide: true });
  return collectProcessOutput(p, t0, write).then((result) => ({ ...result, sessionId, usageFile }));
}

const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
export const writeState = (dir, s) => fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ ...s, pid: process.pid, updated: new Date().toISOString() }, null, 2));

export function recordPreflightFailure(stateDir, runsFile, task, cfg, reason) {
  const ts = new Date().toISOString();
  const prior = readJson(path.join(stateDir, 'state.json'), {});
  writeState(stateDir, {
    ...prior,
    status: 'halted',
    task,
    step: 'preflight',
    reason,
    failure: { stage: 'preflight', exitCode: null, stderr: reason }
  });
  fs.appendFileSync(runsFile, JSON.stringify({
    ts, task, taskId: task, runner: 'hub-agent', result: 'preflight-failed', error: reason, failureStage: 'preflight',
    checkStatus: 'not-recorded', provider: cfg.provider, model: cfg.model, durationMs: 0, yen: 0, costUsd: 0
  }) + '\n');
}

export function validateStagingWorktree(repoDir, taskId, resumeTaskId) {
  const branch = execHidden('git', ['branch', '--show-current'], { cwd: repoDir, encoding: 'utf8' }).trim();
  const dirty = execHidden('git', ['status', '--short', '--untracked-files=all'], { cwd: repoDir, encoding: 'utf8' }).trim();
  if (branch !== 'staging') throw new Error(`refusing overnight work on branch "${branch}", not staging`);
  if (dirty && resumeTaskId !== taskId) throw new Error(`staging worktree is not clean:\n${dirty}`);
  return { dirty: Boolean(dirty), resumed: Boolean(dirty && resumeTaskId === taskId) };
}

export async function sendTelegramPing(cfg, text, spawnProcess = spawn, log = console.log, errorLog = console.error) {
  const script = path.join(cfg.repoDir, 'scripts', 'notify-telegram.mjs');
  let result;
  try {
    result = await new Promise((resolve) => {
      const child = spawnProcess(process.execPath, [script, '--stdin'], {
        cwd: cfg.repoDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (code, output = '', error = '') => {
        if (settled) return;
        settled = true;
        resolve({ code, output, error });
      };
      child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      child.stdin.once('error', (error) => finish(-1, '', error.message));
      child.once('error', (error) => finish(-1, '', error.message));
      child.once('close', (code) => finish(code, stdout, stderr));
      child.stdin.end(JSON.stringify({ type: 'plain', text }));
    });
  } catch (error) {
    result = { code: -1, output: '', error: error instanceof Error ? error.message : String(error) };
  }
  if (result.code === 0) log(`[telegram] ${result.output.trim() || 'ping sent'}`);
  else errorLog(`[telegram] ping failed (exit ${result.code}): ${result.error || result.output || 'unknown error'}`);
  return result.code === 0;
}

/** cmd.exe-safe one-line prompt (Windows spawn uses a shell): no newlines, no & | < > ^ " % characters. */
export function shellSafePrompt(prompt) {
  return String(prompt).replace(/\r?\n+/g, ' ').replace(/[&|<>^"%]/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

export function isAllowanceFailure(text) {
  return /\b(?:allowance|quota|rate[\s_-]?limit(?:[_-][a-z]+)*|too many requests|usage limit|premium requests? (?:are )?(?:exhausted|used up|exceeded))\b/i.test(String(text));
}

export function readCopilotSessionErrors(sessionId, home = process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot')) {
  if (!/^[0-9a-f-]{36}$/i.test(String(sessionId || ''))) return '';
  let text;
  try {
    text = fs.readFileSync(path.join(home, 'session-state', sessionId, 'events.jsonl'), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
  const messages = [];
  for (const line of text.split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      const message = event.type === 'session.error' ? event.data?.message || event.data?.error : null;
      if (typeof message === 'string') messages.push(message);
    } catch { /* partial line */ }
  }
  return messages.join('\n');
}

export async function runCopilotWithFallback(cfg, model, prompt, run = runCopilot, request = fetch, log = console.log, onAccountSwitch = async () => {}) {
  const first = await run(cfg, model, prompt);
  if (first.code === 0) return { result: first, attempts: [first], switchedAccount: null, switchError: null };
  let sessionErrors = '';
  try { sessionErrors = readCopilotSessionErrors(first.sessionId); }
  catch (error) { log(`Could not read Copilot session errors: ${error instanceof Error ? error.message : String(error)}`); }
  if (!isAllowanceFailure(`${first.out}\n${sessionErrors}`)) return { result: first, attempts: [first], switchedAccount: null, switchError: null };
  const endpoint = cfg.accountsApiUrl || 'http://127.0.0.1:5180/api/ai/agent';
  try {
    const accountsResponse = await request(`${endpoint}?accounts=1`);
    if (!accountsResponse.ok) throw new Error(`Account list returned HTTP ${accountsResponse.status}.`);
    const accountsData = await accountsResponse.json();
    const accounts = Array.isArray(accountsData?.accounts) ? accountsData.accounts : [];
    if (accounts.length < 2) throw new Error('No other signed-in Copilot account is available.');
    const active = accounts.findIndex((account) => account.active);
    if (active < 0) throw new Error('The active signed-in Copilot account could not be identified.');
    const next = accounts[(active + 1 + accounts.length) % accounts.length];
    if (!next?.login) throw new Error('The next signed-in Copilot account is invalid.');
    const switched = await request(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'accountsSwitch', login: next.login })
    });
    if (!switched.ok) throw new Error(`Copilot account switch returned HTTP ${switched.status}.`);
    const switchData = await switched.json();
    if (!Array.isArray(switchData?.accounts) || !switchData.accounts.some((account) => account.login === next.login && account.active)) {
      throw new Error('Copilot account switch was not confirmed.');
    }
    log(`Copilot allowance failure; switched account to ${next.login}; retrying the same task once.`);
    await onAccountSwitch(next.login);
    const retry = await run(cfg, model, prompt);
    return { result: retry, attempts: [first, retry], switchedAccount: next.login, switchError: null };
  } catch (error) {
    return { result: first, attempts: [first], switchedAccount: null, switchError: error instanceof Error ? error.message : String(error) };
  }
}

export function blockStillOpenTask(repoDir, taskId, reason) {
  if (!taskId) return false;
  const file = path.join(repoDir, 'BOARD.md');
  const text = fs.readFileSync(file, 'utf8');
  const escaped = taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^(\\s*- )\\[ \\]( \\*\\*${escaped}(?:\\s|\\*|:)[^\\r\\n]*)$`, 'gm');
  const matches = [...text.matchAll(re)];
  if (matches.length !== 1) return false;
  const cleanReason = String(reason).replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 180);
  fs.writeFileSync(file, text.replace(re, (_line, prefix, rest) => `${prefix}[!]${rest} (blocked: ${cleanReason})`));
  return true;
}

export function commitStagedTask(repoDir, taskId) {
  const branch = execHidden('git', ['branch', '--show-current'], { cwd: repoDir, encoding: 'utf8' }).trim();
  if (branch !== 'staging') throw new Error(`Refusing to commit overnight work on branch "${branch}", not staging.`);
  execHidden('git', ['diff', '--check'], { cwd: repoDir, stdio: 'pipe' });
  withGitLockRetry(() => {
    execHidden('git', ['add', '-A'], { cwd: repoDir, stdio: 'pipe' });
  }, { cwd: repoDir });
  const changed = execHidden('git', ['diff', '--cached', '--name-only'], { cwd: repoDir, encoding: 'utf8' }).trim();
  // A clean finish with nothing to stage is a valid no-diff outcome, not a failed
  // commit. The caller records it honestly and moves on instead of halting.
  if (!changed) return null;
  withGitLockRetry(() => {
    execHidden('git', ['commit', '-m', `feat(agent): ${taskId || 'task'} staged task`, '-m', 'Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>'], { cwd: repoDir, stdio: 'pipe' });
  }, { cwd: repoDir });
  return execHidden('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

const GIT_LOCK_RE = /index\.lock|Unable to create .*\.lock/i;

const STALE_GIT_LOCK_MAX_AGE_MS = 10_000;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// A stale .git/index.lock is left behind when a git process is killed or
// crashes mid-operation (e.g. the runner is restarted while a commit is in
// flight). Git then refuses every index-writing command until the lock is
// removed by hand. Remove it only when it is older than maxAgeMs so we never
// clobber a lock a live git process still holds.
function clearStaleGitLock(cwd, maxAgeMs = STALE_GIT_LOCK_MAX_AGE_MS) {
  const lockPath = path.join(cwd, '.git', 'index.lock');
  let stat;
  try {
    stat = fs.statSync(lockPath);
  } catch {
    return false; // no lock present
  }
  if (Date.now() - stat.mtimeMs < maxAgeMs) return false; // fresh: leave it alone
  try {
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

export function withGitLockRetry(fn, { delays = [400, 800, 1200, 1600], wait = sleepSync, cwd = null } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (error) {
      const msg = `${error instanceof Error ? error.message : String(error)}\n${error?.stderr ? String(error.stderr) : ''}`;
      if (!GIT_LOCK_RE.test(msg) || attempt >= delays.length) throw error;
      // On the last allowed attempt, clear a stale index.lock first so the
      // retry can succeed instead of failing forever on a lock a dead process
      // left behind. Fresh locks (live git processes) are left untouched.
      if (cwd && attempt === delays.length - 1 && clearStaleGitLock(cwd)) {
        console.warn(`[git-lock] Removed stale .git/index.lock in ${cwd} before final retry.`);
      }
      wait(delays[attempt]);
    }
  }
}

function git(repoDir, args, options = {}) {
  return withGitLockRetry(() => execHidden('git', args, { cwd: repoDir, encoding: 'utf8', ...options }).trim(), { cwd: repoDir });
}

function boardTaskLineStatus(line) {
  if (/^\s*- \[x\] \*\*/i.test(line)) return 'x';
  if (/^\s*- \[!\] \*\*/i.test(line)) return '!';
  if (/^\s*- \[ \] \*\*/i.test(line)) return ' ';
  return null;
}

function boardTaskId(line) {
  if (!boardTaskLineStatus(line)) return null;
  return line.match(/\*\*([A-Z0-9][A-Z0-9-]*)/)?.[1] ?? null;
}

export function mergeBoardQueues(mainText, stagingText) {
  const mainLines = mainText.split(/\r?\n/);
  const stagingLines = stagingText.split(/\r?\n/);
  const mainById = new Map();
  const stagingById = new Map();
  for (const [lines, byId, label] of [[mainLines, mainById, 'main'], [stagingLines, stagingById, 'staging']]) {
    for (const line of lines) {
      const id = boardTaskId(line);
      if (!id) continue;
      if (byId.has(id)) {
        if (boardTaskLineStatus(byId.get(id)) === 'x' && boardTaskLineStatus(line) === 'x') continue;
        throw new Error(`BOARD queue mismatch: ${label} has duplicate task ${id}.`);
      }
      byId.set(id, line);
    }
  }

  const merged = stagingLines.map((line) => {
    const id = boardTaskId(line);
    if (!id) return line;
    const mainLine = mainById.get(id);
    if (!mainLine) return line;
    const stagingStatus = boardTaskLineStatus(line);
    const mainStatus = boardTaskLineStatus(mainLine);
    if (stagingStatus === 'x') return line;
    if (mainStatus === 'x') return mainLine;
    if (stagingStatus === '!') return line;
    if (mainStatus === '!') return mainLine;
    return line;
  });

  for (const mainLine of mainLines) {
    const id = boardTaskId(mainLine);
    if (!id || stagingById.has(id)) continue;
    const mainIndex = mainLines.indexOf(mainLine);
    let insertAt = -1;
    for (let i = mainIndex + 1; i < mainLines.length; i++) {
      const nextId = boardTaskId(mainLines[i]);
      if (!nextId) continue;
      const nextIndex = merged.findIndex((line) => boardTaskId(line) === nextId);
      if (nextIndex >= 0) { insertAt = nextIndex; break; }
    }
    if (insertAt >= 0) merged.splice(insertAt, 0, mainLine);
    else merged.push(mainLine);
  }
  return merged.join('\n');
}

export function syncBoardQueueFromMain(repoDir, deliveryRepoDir = null) {
  const hasOrigin = git(repoDir, ['remote']).split(/\r?\n/).includes('origin');
  const sourceRepo = !hasOrigin && deliveryRepoDir ? deliveryRepoDir : repoDir;
  git(sourceRepo, ['fetch', '--no-tags', 'origin', 'refs/heads/main']);
  const mainHead = git(sourceRepo, ['rev-parse', 'FETCH_HEAD']);
  const mainText = git(sourceRepo, ['show', 'FETCH_HEAD:BOARD.md']);
  const boardPath = path.join(repoDir, 'BOARD.md');
  const stagingText = fs.readFileSync(boardPath, 'utf8');
  const merged = mergeBoardQueues(mainText, stagingText);

  // Keep the staging code tree in lockstep with main so the AI never edits a
  // stale snapshot (the root cause of delivery conflicts from the old
  // "git apply --cached --3way" path). Fetch main's objects into a staging
  // repo that has no origin remote, then rebuild index + worktree from main's
  // tree. validateStagingWorktree runs before this and guarantees the
  // worktree is clean, so no uncommitted AI work is ever discarded here.
  if (!hasOrigin && deliveryRepoDir) {
    const originUrl = git(deliveryRepoDir, ['remote', 'get-url', 'origin']);
    git(repoDir, ['fetch', '--no-tags', '--force', originUrl, 'refs/heads/main']);
  }
  git(repoDir, ['read-tree', '-u', '--reset', `${mainHead}^{tree}`]);
  fs.writeFileSync(boardPath, merged);

  if (!execHidden('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' }).trim()) return false;
  execHidden('git', ['diff', '--check'], { cwd: repoDir, stdio: 'pipe' });
  withGitLockRetry(() => {
    execHidden('git', ['add', '-A'], { cwd: repoDir, stdio: 'pipe' });
  }, { cwd: repoDir });
  // A re-sync with an unchanged main is a no-op: read-tree already reset the
  // index to main's tree and the merged BOARD.md equals what the previous sync
  // commit recorded, so add -A leaves nothing staged. git commit would then
  // exit 1 with 'nothing to commit, working tree clean' and wrongly halt the
  // agent, so bail out instead of committing.
  if (!execHidden('git', ['diff', '--cached', '--name-only'], { cwd: repoDir, encoding: 'utf8' }).trim()) return false;
  withGitLockRetry(() => {
    execHidden('git', ['commit', '-m', 'chore(agent): sync BOARD queue from main', '-m', 'Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>'], { cwd: repoDir, stdio: 'pipe' });
  }, { cwd: repoDir });
  return true;
}

function markBoardTaskDone(text, taskId) {
  const escaped = taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const line = new RegExp(`^(\\s*- )\\[ \\]( \\*\\*${escaped}(?:\\s|\\*|:)[^\\r\\n]*)$`, 'gm');
  const matches = [...text.matchAll(line)];
  if (matches.length !== 1) throw new Error(`Expected one open BOARD line for ${taskId}, found ${matches.length}.`);
  return text.replace(line, (_whole, prefix, rest) => `${prefix}[x]${rest} → Delivered to main after checks passed.`);
}

function boardTaskIsDoneText(text, taskId) {
  const escaped = taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*- \\[x\\] \\*\\*${escaped}(?:\\s|\\*|:)`, 'm').test(text);
}

function mergeSingleLineChange(baseText, currentText, incomingText) {
  const base = baseText.split('\n');
  const incoming = incomingText.split('\n');
  let start = 0;
  while (start < base.length && start < incoming.length && base[start] === incoming[start]) start++;
  let end = 0;
  while (end < base.length - start && end < incoming.length - start &&
    base[base.length - 1 - end] === incoming[incoming.length - 1 - end]) end++;
  const removed = base.slice(start, base.length - end);
  const added = incoming.slice(start, incoming.length - end);
  if (removed.length !== 1 || added.length !== 1) {
    throw new Error('Only one-line docs/INDEX.md replacements can be merged automatically.');
  }

  const current = currentText.split('\n');
  const oldLines = current.reduce((matches, line, index) => line === removed[0] ? [...matches, index] : matches, []);
  const newCount = current.filter((line) => line === added[0]).length;
  if (oldLines.length === 0 && newCount === 1) return currentText;
  if (oldLines.length !== 1 || newCount !== 0) {
    throw new Error('The docs/INDEX.md entry overlaps with a main edit.');
  }
  current[oldLines[0]] = added[0];
  return current.join('\n');
}

function resolveIndexEntryConflict(repoDir, taskCommit, deliveryRepoDir, env) {
  const unresolved = git(deliveryRepoDir, ['diff', '--name-only', '--diff-filter=U'], { env })
    .split(/\r?\n/).filter(Boolean);
  if (unresolved.length !== 1 || unresolved[0] !== 'docs/INDEX.md') return false;

  const baseText = execHidden('git', ['show', `${taskCommit}^:docs/INDEX.md`], { cwd: repoDir, encoding: 'utf8' });
  const incomingText = execHidden('git', ['show', `${taskCommit}:docs/INDEX.md`], { cwd: repoDir, encoding: 'utf8' });
  const currentText = execHidden('git', ['show', ':2:docs/INDEX.md'], { cwd: deliveryRepoDir, env, encoding: 'utf8' });
  const merged = mergeSingleLineChange(baseText, currentText, incomingText);
  const blob = execHidden('git', ['hash-object', '-w', '--stdin'], {
    cwd: deliveryRepoDir, env, input: merged, encoding: 'utf8'
  }).trim();
  execHidden('git', ['update-index', '--force-remove', '--', 'docs/INDEX.md'], { cwd: deliveryRepoDir, env });
  execHidden('git', ['update-index', '--add', '--cacheinfo', `100644,${blob},docs/INDEX.md`], { cwd: deliveryRepoDir, env });
  return true;
}

function findDeliveredTaskCommit(stagingRepoDir, deliveryRepoDir, base, taskCommit, taskId) {
  const stagedSubject = git(stagingRepoDir, ['show', '-s', '--format=%s', taskCommit]);
  const candidates = git(deliveryRepoDir, ['log', '--format=%H%x09%s', base])
    .split(/\r?\n/)
    .filter((line) => line.slice(line.indexOf('\t') + 1) === stagedSubject)
    .map((line) => line.slice(0, line.indexOf('\t')));
  if (!candidates.length) {
    const board = git(deliveryRepoDir, ['show', `${base}:BOARD.md`]);
    if (boardTaskIsDoneText(board, taskId)) {
      const boardCommit = git(deliveryRepoDir, ['log', '-n', '1', '--format=%H', base, '--', 'BOARD.md']);
      return boardCommit || base;
    }
    return null;
  }
  if (candidates.length !== 1) throw new Error(`Found multiple main commits for ${taskId}; manual delivery review is required.`);

  const board = git(deliveryRepoDir, ['show', `${base}:BOARD.md`]);
  if (!boardTaskIsDoneText(board, taskId)) throw new Error(`Main has a matching task commit but ${taskId} is not marked done.`);
  const message = git(deliveryRepoDir, ['show', '-s', '--format=%B', candidates[0]]);
  const stagedCommitTrailer = message.match(/^Staged-Commit: ([0-9a-f]{40})$/m)?.[1];
  const patchHashTrailer = message.match(/^Staged-Patch-SHA256: ([0-9a-f]{64})$/m)?.[1];
  const checksPassed = /^Delivery-Checks: passed$/m.test(message);
  if (stagedCommitTrailer || patchHashTrailer || checksPassed) {
    const stagedPatch = execHidden('git', ['diff', '--binary', `${taskCommit}^`, taskCommit], {
      cwd: stagingRepoDir, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024
    });
    const stagedFiles = git(stagingRepoDir, ['diff-tree', '--no-commit-id', '--name-only', '-r', taskCommit])
      .split(/\r?\n/).filter(Boolean).filter((file) => file !== 'BOARD.md').sort();
    const deliveredFiles = git(deliveryRepoDir, ['diff-tree', '--no-commit-id', '--name-only', '-r', candidates[0]])
      .split(/\r?\n/).filter(Boolean).filter((file) => file !== 'BOARD.md').sort();
    const additionalFiles = [...message.matchAll(/^Delivery-Additional-File: (.+)$/gm)].map((match) => match[1]);
    const expectedFiles = [...new Set([...stagedFiles, ...additionalFiles])].sort();
    const exactProof = stagedCommitTrailer === taskCommit
      && patchHashTrailer === createHash('sha256').update(stagedPatch).digest('hex')
      && checksPassed
      && additionalFiles.length === new Set(additionalFiles).size
      && JSON.stringify(deliveredFiles) === JSON.stringify(expectedFiles);
    if (!exactProof) throw new Error(`Main has a manual delivery for ${taskId}, but its staged-commit proof does not match.`);
    return candidates[0];
  }
  const patch = execHidden('git', ['diff', '--binary', `${taskCommit}^`, taskCommit, '--', '.', ':(exclude)BOARD.md', ':(exclude)docs/INDEX.md'], {
    cwd: stagingRepoDir, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024
  });
  const indexPatch = execHidden('git', ['diff', '--binary', `${taskCommit}^`, taskCommit, '--', 'docs/INDEX.md'], {
    cwd: stagingRepoDir, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024
  });
  if (!patch.trim() && !indexPatch.trim()) throw new Error(`The staged commit for ${taskId} has no task changes to verify.`);

  const indexFile = path.join(os.tmpdir(), `hub-agent-verify-index-${randomUUID()}`);
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  try {
    git(deliveryRepoDir, ['read-tree', `${candidates[0]}^{tree}`], { env });
    if (patch.trim()) {
      execHidden('git', ['apply', '--cached', '--reverse', '--check', '--3way'], {
        cwd: deliveryRepoDir, env, input: patch, stdio: 'pipe'
      });
    }
    if (indexPatch.trim()) {
      const baseText = execHidden('git', ['show', `${taskCommit}^:docs/INDEX.md`], { cwd: stagingRepoDir, encoding: 'utf8' });
      const incomingText = execHidden('git', ['show', `${taskCommit}:docs/INDEX.md`], { cwd: stagingRepoDir, encoding: 'utf8' });
      const currentText = execHidden('git', ['show', `${candidates[0]}:docs/INDEX.md`], { cwd: deliveryRepoDir, encoding: 'utf8' });
      if (mergeSingleLineChange(baseText, currentText, incomingText) !== currentText) {
        throw new Error(`Main is missing the staged docs/INDEX.md change for ${taskId}.`);
      }
    }
  } catch {
    throw new Error(`Main has a matching commit for ${taskId}, but its staged changes could not be verified.`);
  } finally {
    fs.rmSync(indexFile, { force: true });
  }
  return candidates[0];
}

/** Push only this task's change onto the fetched main tip; staging history never reaches origin/main. */
export function deliverStagedTaskToMain(repoDir, taskCommit, taskId, stateDir, deliveryRepoDir) {
  if (!deliveryRepoDir) throw new Error('The main delivery checkout is not configured.');
  const branch = git(repoDir, ['branch', '--show-current']);
  if (branch !== 'staging') throw new Error(`Refusing delivery from branch "${branch}", not staging.`);
  if (git(deliveryRepoDir, ['branch', '--show-current']) !== 'main') throw new Error('The delivery checkout must be on main.');
  git(deliveryRepoDir, ['fetch', '--no-tags', 'origin', 'refs/heads/main']);
  const base = git(deliveryRepoDir, ['rev-parse', 'FETCH_HEAD']);
  const stateFile = stateDir ? path.join(stateDir, 'state.json') : '';
  const prior = stateFile ? readJson(stateFile, {}) : {};
  if (prior.stagedCommit === taskCommit && prior.deliveryCommit) {
    try {
      execHidden('git', ['merge-base', '--is-ancestor', prior.deliveryCommit, base], { cwd: deliveryRepoDir, stdio: 'ignore' });
      return prior.deliveryCommit;
    } catch { /* The pending commit is not on main; rebuild against the latest main tip. */ }
  }

  if (git(repoDir, ['status', '--porcelain'])) throw new Error('The staging checkout must be clean before delivery.');
  const alreadyDelivered = findDeliveredTaskCommit(repoDir, deliveryRepoDir, base, taskCommit, taskId);
  if (alreadyDelivered) return alreadyDelivered;
  if (git(repoDir, ['rev-parse', 'HEAD']) !== taskCommit) throw new Error('The task commit is no longer the staging HEAD.');
  git(deliveryRepoDir, ['fetch', '--no-tags', repoDir, taskCommit]);

  const indexFile = path.join(os.tmpdir(), `hub-agent-index-${randomUUID()}`);
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  try {
    git(deliveryRepoDir, ['read-tree', base], { env });
    const patch = execHidden('git', ['diff', '--binary', `${taskCommit}^`, taskCommit], {
      cwd: repoDir, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024
    });
    if (patch.trim()) {
      try {
        execHidden('git', ['apply', '--cached', '--3way'], { cwd: deliveryRepoDir, env, input: patch, stdio: 'pipe' });
      } catch (error) {
        if (!resolveIndexEntryConflict(repoDir, taskCommit, deliveryRepoDir, env)) throw error;
      }
    }

    const board = git(deliveryRepoDir, ['show', ':BOARD.md'], { env });
    const updatedBoard = markBoardTaskDone(board, taskId);
    const blob = execHidden('git', ['hash-object', '-w', '--stdin'], { cwd: deliveryRepoDir, env, input: updatedBoard, encoding: 'utf8' }).trim();
    git(deliveryRepoDir, ['update-index', '--add', '--cacheinfo', `100644,${blob},BOARD.md`], { env });
    const tree = git(deliveryRepoDir, ['write-tree'], { env });
    const message = git(repoDir, ['show', '-s', '--format=%B', taskCommit]);
    const delivered = execHidden('git', ['commit-tree', tree, '-p', base], { cwd: deliveryRepoDir, env, input: message, encoding: 'utf8' }).trim();
    if (stateDir) {
      fs.mkdirSync(stateDir, { recursive: true });
      writeState(stateDir, { ...prior, status: 'halted', task: taskId, reason: 'main delivery pending', deliveryPending: true, stagedCommit: taskCommit, deliveryCommit: delivered });
    }
    git(deliveryRepoDir, ['push', 'origin', `${delivered}:refs/heads/main`]);
    return delivered;
  } finally {
    fs.rmSync(indexFile, { force: true });
  }
}

export function markLocalTaskDone(repoDir, taskId, note = 'Delivered to main after checks passed.') {
  const script = path.join(repoDir, 'scripts', 'board.mjs');
  execHidden(process.execPath, [script, 'done', taskId, note], { cwd: repoDir, stdio: 'pipe' });
  withGitLockRetry(() => execHidden('git', ['add', '--', 'BOARD.md'], { cwd: repoDir, stdio: 'pipe' }), { cwd: repoDir });
  if (execHidden('git', ['diff', '--cached', '--name-only'], { cwd: repoDir, encoding: 'utf8' }).trim()) {
    withGitLockRetry(() => execHidden('git', ['commit', '-m', `chore(agent): record ${taskId} delivery`, '-m', 'Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>'], { cwd: repoDir, stdio: 'pipe' }), { cwd: repoDir });
  }
  return git(repoDir, ['rev-parse', 'HEAD']);
}

export function recoverPendingDelivery(cfg, stateDir, runsFile = path.join(stateDir, 'runs.jsonl')) {
  const stateFile = path.join(stateDir, 'state.json');
  const prior = readJson(stateFile, {});
  if (prior.deliveryPending !== true || typeof prior.task !== 'string' || typeof prior.stagedCommit !== 'string') {
    throw new Error('There is no complete pending main delivery to recover.');
  }

  const at = new Date().toISOString();
  let delivered;
  try {
    delivered = deliverStagedTaskToMain(cfg.repoDir, prior.stagedCommit, prior.task, stateDir, cfg.deliveryRepoDir);
    if (!boardTaskIsDone(cfg.repoDir, prior.task)) markLocalTaskDone(cfg.repoDir, prior.task);
    const priorRuns = fs.existsSync(runsFile) ? fs.readFileSync(runsFile, 'utf8').split(/\r?\n/).filter(Boolean) : [];
    const alreadyRecorded = priorRuns.some((line) => {
      try {
        const run = JSON.parse(line);
        return run.result === 'delivery-recovered' && run.stagedCommit === prior.stagedCommit && run.commit === delivered;
      } catch { return false; }
    });
    if (!alreadyRecorded) {
      fs.mkdirSync(path.dirname(runsFile), { recursive: true });
      fs.appendFileSync(runsFile, JSON.stringify({
        ts: at, task: prior.task, taskId: prior.task, project: cfg.projectLabel,
        runner: 'hub-agent', provider: 'none', model: 'none', yen: 0, costUsd: 0, commit: delivered,
        stagedCommit: prior.stagedCommit, result: 'delivery-recovered', failureStage: null, checkStatus: 'passed'
      }) + '\n');
    }
  } catch (error) {
    const reason = `main delivery recovery failed: ${error instanceof Error ? error.message : String(error)}`;
    const latest = readJson(stateFile, prior);
    writeState(stateDir, {
      ...latest,
      status: 'halted',
      task: prior.task,
      step: 'main delivery recovery failed',
      ...(typeof prior.reason === 'string' ? { reason: prior.reason } : {}),
      ...(prior.failure ? { failure: prior.failure } : {}),
      deliveryPending: true,
      stagedCommit: prior.stagedCommit,
      deliveryRecovery: { status: 'failed', at, reason }
    });
    throw error;
  }

  const latest = readJson(stateFile, prior);
  writeState(stateDir, {
    ...latest,
    status: 'idle',
    task: prior.task,
    step: `main delivery recovered (${delivered.slice(0, 12)})`,
    ...(typeof prior.reason === 'string' ? { reason: prior.reason } : {}),
    ...(prior.failure ? { failure: prior.failure } : {}),
    deliveryPending: false,
    stagedCommit: prior.stagedCommit,
    deliveryCommit: delivered,
    deliveryRecovery: { status: 'succeeded', at, commit: delivered }
  });
  return delivered;
}

export function boardTaskIsDone(repoDir, taskId) {
  return boardTaskIsDoneText(fs.readFileSync(path.join(repoDir, 'BOARD.md'), 'utf8'), taskId);
}

export function changedTaskFiles(repoDir) {
  const names = [
    ...git(repoDir, ['diff', '--name-only']).split(/\r?\n/),
    ...git(repoDir, ['diff', '--cached', '--name-only']).split(/\r?\n/),
    ...git(repoDir, ['ls-files', '--others', '--exclude-standard']).split(/\r?\n/)
  ];
  return [...new Set(names.filter(Boolean))];
}

export function runRequiredTaskChecks(repoDir, files, execute = execHidden) {
  const run = (command, args) => execute(command, args, { cwd: repoDir, stdio: 'pipe', maxBuffer: 16 * 1024 * 1024, timeout: 10 * 60 * 1000 });
  const pnpm = resolvePnpmCommand();
  run('git', ['diff', '--check']);
  const hubFiles = files.filter((file) => file.startsWith('apps/hub/'));
  const hubTests = hubFiles.filter((file) => /^apps\/hub\/src\/.*\.test\.ts$/.test(file)).map((file) => file.slice('apps/hub/'.length));
  if (hubTests.length) run(pnpm, ['--filter', 'hub', 'exec', 'vitest', 'run', ...hubTests, '--reporter=dot']);
  if (hubFiles.length) run(pnpm, ['--filter', 'hub', 'check']);
  const nodeTests = files.filter((file) => /\.test\.(?:mjs|js)$/.test(file) && !file.startsWith('apps/hub/'));
  if (nodeTests.length) run(process.execPath, ['--test', ...nodeTests]);
  return ['git diff --check', ...(hubTests.length ? [`Hub focused tests (${hubTests.length})`] : []), ...(hubFiles.length ? ['Hub type-check'] : []), ...(nodeTests.length ? [`Node tests (${nodeTests.length})`] : [])];
}

async function captureReview(cfg, commit) {
  const endpoint = cfg.reviewApiUrl || 'http://127.0.0.1:5173/api/ai/agent';
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'captureReview', commit }),
    signal: AbortSignal.timeout(180_000)
  });
  if (!response.ok) throw new Error(`Screenshot capture returned HTTP ${response.status}.`);
}

export async function captureReviewBestEffort(capture, log = console.error) {
  try {
    await capture();
    return null;
  } catch (error) {
    const reason = `review screenshot capture failed: ${error instanceof Error ? error.message : String(error)}`;
    log(`${reason}; the committed task will continue.`);
    return reason;
  }
}

export function buildOpenCodeEnv(cfg, model = cfg?.model, baseEnv = process.env, readEnv = readEnvOrRegistry) {
  const env = { ...baseEnv };
  if ((cfg?.provider === 'deepseek' || String(model || '').startsWith('deepseek/')) && !env.DEEPSEEK_API_KEY) {
    const key = readEnv('DEEPSEEK_API_KEY', baseEnv);
    if (key) env.DEEPSEEK_API_KEY = key;
  }
  return env;
}

function runOpenCode(cfg, model, prompt, write, governor = null, liveLogPath = null, onSessionId = null) {
  if (process.platform === 'win32') prompt = '"' + shellSafePrompt(prompt) + '"';
  if (liveLogPath) {
    fs.mkdirSync(path.dirname(liveLogPath), { recursive: true });
    fs.writeFileSync(liveLogPath, '');
  }
  let seenSession = '';
  const t0 = Date.now();
  const env = buildOpenCodeEnv(cfg, model);
  const p = spawn('opencode', ['--standalone', 'run', '--format', 'json', '--thinking', '--auto', '-m', model, prompt], { cwd: cfg.repoDir, env, stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32', windowsHide: true });
  return collectProcessOutput(p, t0, write, (line, child) => {
    if (liveLogPath && line.trim()) {
      try { fs.appendFileSync(liveLogPath, line + '\n'); } catch { /* best-effort live log */ }
    }
    if (!seenSession && onSessionId && line.trim().startsWith('{')) {
      try {
        const ev = JSON.parse(line);
        if (typeof ev.sessionID === 'string' && ev.sessionID) {
          seenSession = ev.sessionID;
          onSessionId(seenSession);
        }
      } catch { /* partial or non-json */ }
    }
    if (governor) {
      const decision = governor.feedLine(line);
      if (decision) killProcessTree(child);
    }
  }, governor ? {
    onTick: (child, lastActivityAt, now) => {
      if (governor.checkWatchdog(now, lastActivityAt)) killProcessTree(child);
    }
  } : undefined);
}

function runAgy(cfg, model, prompt, write, governor = null, liveLogPath = null, onSessionId = null) {
  if (liveLogPath) {
    fs.mkdirSync(path.dirname(liveLogPath), { recursive: true });
    fs.writeFileSync(liveLogPath, '');
  }
  let seenSession = '';
  const t0 = Date.now();
  const args = ['-p', prompt, '--output-format', 'stream-json', '--model', model, '--disable-slash-commands'];
  if (cfg.agyMode) args.push('--mode', cfg.agyMode);
  if (cfg.dangerouslySkipPermissions === true) args.push('--dangerously-skip-permissions');
  const p = spawn(resolveAgyCommand(), args, { cwd: cfg.repoDir, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true });
  return collectProcessOutput(p, t0, write, (line, child) => {
    if (liveLogPath && line.trim()) {
      try { fs.appendFileSync(liveLogPath, line + '\n'); } catch { /* best-effort live log */ }
    }
    if (!seenSession && onSessionId && line.trim().startsWith('{')) {
      try {
        const ev = JSON.parse(line);
        if (typeof ev.conversation_id === 'string' && ev.conversation_id) {
          seenSession = ev.conversation_id;
          onSessionId(seenSession);
        }
      } catch { /* partial or non-json */ }
    }
    if (governor) {
      const decision = governor.feedLine(line);
      if (decision) killProcessTree(child);
    }
  }, governor ? {
    onTick: (child, lastActivityAt, now) => {
      if (governor.checkWatchdog(now, lastActivityAt)) killProcessTree(child);
    }
  } : undefined);
}

async function activeCopilotLogin(cfg) {
  try {
    const endpoint = cfg.accountsApiUrl || 'http://127.0.0.1:5180/api/ai/agent';
    const response = await fetch(`${endpoint}?accounts=1`);
    if (!response.ok) throw new Error(`Account list returned HTTP ${response.status}.`);
    const data = await response.json();
    const login = Array.isArray(data?.accounts) ? data.accounts.find((account) => account.active)?.login : null;
    if (typeof login !== 'string' || !login) throw new Error('The active signed-in account was not reported.');
    return login;
  } catch (error) {
    console.error(`[copilot usage] Could not identify the active account: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function recordCopilotUsage(stateDir, attempts, initialLogin, switchedAccount) {
  const file = path.join(stateDir, 'copilot-usage.jsonl');
  const accounts = attempts.map((_attempt, index) => index === 0 ? initialLogin : switchedAccount);
  for (const [index, attempt] of attempts.entries()) {
    try {
      const report = attempt.usageFile && fs.existsSync(attempt.usageFile)
        ? parseCopilotUsageSnapshot(fs.readFileSync(attempt.usageFile, 'utf8'))
        : null;
      const result = parseCopilotUsage(attempt.out);
      const login = accounts[index];
      if (!login) {
        console.error('[copilot usage] Usage was not cached because the account could not be identified.');
        continue;
      }
      const aiCredits = report?.aiCredits ?? 0;
      if (!aiCredits && !result.premiumRequests) continue;
      fs.appendFileSync(file, JSON.stringify({
        at: new Date().toISOString(),
        login,
        aiCredits,
        premiumRequests: result.premiumRequests
      }) + '\n');
    } catch (error) {
      console.error(`[copilot usage] Could not cache run usage: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (attempt.usageFile && fs.existsSync(attempt.usageFile)) fs.rmSync(attempt.usageFile);
    }
  }
}

export async function main(argv) {
  const args = parseArgs(argv);
  if (!args.config) { console.error('usage: runner.mjs --config <file> [--dry-run|--stop]'); return 2; }
  let cfg = loadConfig(args.config);
  const stateDir = path.resolve(path.dirname(args.config), cfg.stateDir || './state');
  fs.mkdirSync(stateDir, { recursive: true });
  const stopFile = path.join(stateDir, 'STOP');
  if (args.stop) { fs.writeFileSync(stopFile, new Date().toISOString()); console.log('stop file written:', stopFile); return 0; }
  fs.rmSync(stopFile, { force: true });

  let runLock = null;
  if (!args.dryRun && !args.recoverDelivery) {
    try {
      runLock = acquireRunnerRepoLock({ configPath: args.config, cfg });
      installRunLockCleanup(runLock);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }

  const tpl = fs.readFileSync(path.join(here, 'prompts', 'task.md'), 'utf8');
  const runsFile = path.join(stateDir, 'runs.jsonl');
  const breaker = makeBreaker(cfg.maxFails || 3);
  const today = new Date().toISOString().slice(0, 10);
  const runs = fs.existsSync(runsFile) ? fs.readFileSync(runsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  let total = runs.reduce((s, r) => s + (r.yen || 0), 0);
  let day = runs.filter((r) => (r.ts || '').startsWith(today)).reduce((s, r) => s + (r.yen || 0), 0);
  const billableRuns = runs.filter((run) => run.result !== 'delivery-recovered');
  const avg = billableRuns.length ? total / billableRuns.length : 100; // yen estimate per task step
  let resumeTaskId = cfg.resumeTaskId;
  let quotaBlocked = null;

  if (args.recoverDelivery) {
    try {
      const delivered = recoverPendingDelivery(cfg, stateDir, runsFile);
      console.log(`main delivery recovered (${delivered})`);
      return 0;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.error(reason);
      return 1;
    }
  }

  for (;;) {
    cfg = loadConfig(args.config); // re-read: caps can be raised mid-task
    if (fs.existsSync(stopFile)) { writeState(stateDir, { status: 'stopped', yen: { total, day } }); console.log('stopped'); return 0; }
    const savedState = readJson(path.join(stateDir, 'state.json'), {});
    if (!args.dryRun && savedState.deliveryPending) {
      console.error('Pending main delivery requires the explicit --recover-delivery action from the Run tab.');
      return 1;
    }
    const board = fs.readFileSync(path.join(cfg.repoDir, 'BOARD.md'), 'utf8');
    // While agy quota is low, only tasks routed to another provider (e.g. [runner:deepseek]) may run.
    const queueFilter = quotaBlocked ? (l) => isNonAgyRouted(l, cfg) : null;
    const quotaPausedNoWork = () => {
      writeState(stateDir, { ...quotaBlocked.state, yen: { total, day, task: 0 } });
      console.log('paused:', quotaBlocked.state.reason, '(no [runner:deepseek] task left)');
      return 0;
    };
    let task = pickTask(board, cfg.taskId, queueFilter);
    if (!task && quotaBlocked) return quotaPausedNoWork();
    if (!task) { writeState(stateDir, { status: 'idle', reason: 'no open task', yen: { total, day } }); console.log('no open task'); return 0; }
    if (!task.id && !args.dryRun) { writeState(stateDir, { status: 'halted', reason: 'open BOARD task has no task ID', yen: { total, day } }); console.error('open BOARD task has no task ID'); return 1; }
    if (!args.dryRun) {
      try {
        const taskResumePermit = resumeTaskId;
        resumeTaskId = null;
        const worktree = validateStagingWorktree(cfg.repoDir, task.id, taskResumePermit);
        if (worktree.resumed) console.log(`Resuming ${task.id} with its preserved staging changes.`);
        if (!worktree.resumed) {
          syncBoardQueueFromMain(cfg.repoDir, cfg.deliveryRepoDir);
          const syncedBoard = fs.readFileSync(path.join(cfg.repoDir, 'BOARD.md'), 'utf8');
          task = pickTask(syncedBoard, cfg.taskId, queueFilter);
          if (!task && quotaBlocked) return quotaPausedNoWork();
          if (!task) {
            writeState(stateDir, { status: 'idle', reason: 'no open runnable task after main/staging BOARD sync', yen: { total, day } });
            console.log('no open runnable task after main/staging BOARD sync');
            return 0;
          }
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const output = commandFailureDetails(error).output;
        const reason = `${detail}${output ? `\n${output.trim()}` : ''}`;
        recordPreflightFailure(stateDir, runsFile, task.id, cfg, reason);
        console.error(reason);
        await sendTelegramPing(cfg, `Agent preflight failed for ${task.id}: ${reason}\nThe staging worktree was not changed.`);
        return 1;
      }
    }
    cfg = applyTaskRunner(cfg, task.line);
    if (cfg.routedFrom) console.log(`[route] ${task.id}: ${cfg.routedFrom} -> ${cfg.provider}/${cfg.model} (task [runner:] tag)`);
    const isCli = cfg.provider === 'copilot-cli';
    const isAgy = cfg.provider === 'agy';
    let model = isCli ? copilotModel(cfg, task.id) : isAgy ? (cfg.model || 'gemini-4-neon-medium') : selectOpenCodeModel(cfg, task.line);
    let scoutBrief = '';
    if (cfg.localScout !== false) {
      if (args.dryRun) {
        scoutBrief = formatHarvestMap(harvestTaskContext(cfg.repoDir, task.line));
      } else {
        let preppedBrief = '';
        if (task.id) {
          try {
            const prepUrl = cfg.taskPrepApiUrl || 'http://127.0.0.1:5173/api/ai/task-prep';
            const prepRes = await fetch(`${prepUrl}?taskId=${encodeURIComponent(task.id)}`, { signal: AbortSignal.timeout(2000) });
            if (prepRes.ok) {
              const prepData = await prepRes.json();
              if (typeof prepData?.brief?.briefText === 'string' && prepData.brief.briefText.trim()) {
                preppedBrief = prepData.brief.briefText.trim();
                console.log(`[scout] Using background supervisor brief for ${task.id} (${prepData.brief.model || 'local'})`);
              }
            }
          } catch { /* fallback to live scout */ }
        }
        if (preppedBrief) {
          scoutBrief = preppedBrief;
        } else {
          writeState(stateDir, { status: 'running', task: task.id, step: 'local scout (prepping brief)', provider: cfg.provider, model, yen: { total, day, task: 0 } });
          const scout = await runLocalScout({
            repoDir: cfg.repoDir,
            taskLine: task.line,
            localUrl: cfg.localScoutUrl || 'http://127.0.0.1:1234/v1',
            model: cfg.scoutModel || 'qwen/qwen3.5-9b',
            thinking: cfg.scoutThinking === true
          });
          scoutBrief = scout.brief;
          if (scout.files) console.log(`[scout] ${scout.files} files mapped (${scout.usedLocalAi ? `local AI ${scout.model}` : 'deterministic map'})`);
        }
      }
    }
    const features = resolveFeatures(cfg);
    const activeFeatures = Object.entries(features).filter(([, on]) => on).map(([k]) => k);
    const prompt = buildPrompt(tpl, cfg.repoDir, task.line, scoutBrief) + buildWarmVerifyHint(task.line, features);
    const estNext = (cfg.provider === 'copilot' || isCli || isAgy || cfg.provider === 'opencode' || /free/i.test(model)) ? 0 : avg;
    const d = decide({ spent: { task: 0, day, total }, caps: cfg.caps, estNext, offPeakOnly: cfg.offPeakOnly, peak: isPeak(new Date()) });

    if (args.dryRun) {
      console.log(`DRY RUN (no model called)\ntask: ${task.id} (BOARD.md line ${task.lineNo})\nprovider/model: ${cfg.provider} / ${model}`);
      console.log(`estimated cost: ~${Math.round(estNext)} yen (avg of ${runs.length} past runs, default 100); spent day ${Math.round(day)} / total ${Math.round(total)}; caps ${JSON.stringify(cfg.caps)}`);
      console.log(`peak now: ${isPeak(new Date())}; decision: ${d.action}${d.reason ? ' - ' + d.reason : ''}`);
      const dryCmd = isCli
        ? `copilot -p "<prompt>" --model ${model} --output-format json --no-ask-user --allow-all`
        : isAgy
          ? `agy -p "<prompt>" --output-format stream-json${cfg.agyMode ? ` --mode ${cfg.agyMode}` : ''} --model ${model}`
          : `opencode --standalone run --format json --auto -m ${model} "<prompt>"`;
      console.log(`command: ${dryCmd}\n--- prompt ---\n${prompt}`);
      return 0;
    }
    if (d.action === 'pause') {
      if (cfg.routedFrom && /peak hours/i.test(d.reason || '')) {
        // A [runner:deepseek] task during JST peak: wait in-process for off-peak instead of parking the whole queue.
        writeState(stateDir, { status: 'running', task: task.id, step: 'waiting for DeepSeek off-peak (JST 13:00 / 19:00)', provider: cfg.provider, model, yen: { total, day, task: 0 } });
        console.log(`[route] ${task.id}: waiting for off-peak before DeepSeek`);
        while (isPeak(new Date())) {
          if (fs.existsSync(stopFile)) { writeState(stateDir, { status: 'stopped', yen: { total, day } }); console.log('stopped'); return 0; }
          await new Promise((r) => setTimeout(r, 60_000));
        }
        continue;
      }
      writeState(stateDir, { status: 'paused', task: task.id, reason: d.reason, yen: { total, day, task: 0 } });
      console.log('paused:', d.reason);
      await sendTelegramPing(cfg, `Agent paused before task ${task.id || '(unknown)'}: ${d.reason}`);
      return 0;
    }
    let preflight = null;
    try {
      preflight = await preflightProviderCheck(cfg);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (error?.code === 'AGY_LOW_QUOTA') {
        const quotaState = {
          status: 'paused',
          pauseKind: 'agy-quota',
          resumeAfter: error.quota?.fiveHourReset || null,
          quota: error.quota || null,
          task: task.id,
          reason
        };
        const freshBoard = fs.readFileSync(path.join(cfg.repoDir, 'BOARD.md'), 'utf8');
        if (!quotaBlocked && cfg.quotaFallback !== false && pickTask(freshBoard, cfg.taskId, (l) => isNonAgyRouted(l, cfg))) {
          quotaBlocked = { state: quotaState };
          console.log(`[route] ${reason} Skipping agy tasks; continuing with [runner:deepseek] tasks.`);
          await sendTelegramPing(cfg, `${reason}\nSkipping design/agy tasks; continuing with [runner:deepseek] tasks.`);
          continue;
        }
        writeState(stateDir, {
          status: 'paused',
          pauseKind: 'agy-quota',
          resumeAfter: error.quota?.fiveHourReset || null,
          quota: error.quota || null,
          task: task.id,
          reason,
          yen: { total, day, task: 0 }
        });
        console.log('paused:', reason);
        await sendTelegramPing(cfg, `Agent paused before task ${task.id || '(unknown)'}: ${reason}`);
        return 0;
      }
      const output = commandFailureDetails(error).output;
      const fullReason = `${reason}${output ? `\n${output.trim()}` : ''}`;
      recordPreflightFailure(stateDir, runsFile, task.id, cfg, fullReason);
      console.error(fullReason);
      await sendTelegramPing(cfg, `Agent preflight failed for ${task.id}: ${fullReason}`);
      return 1;
    }
    let steppedDownFrom = null;
    let steppedDownReason = null;
    if (isAgy) {
      const chosen = selectAgyModelForTask(model, task.line, preflight?.agyQuota, cfg);
      if (chosen.steppedDownFrom) {
        steppedDownFrom = chosen.steppedDownFrom;
        steppedDownReason = chosen.steppedDownReason;
        model = chosen.model;
        console.log(`[agy] Stepping down ${steppedDownFrom} -> ${model} (${steppedDownReason}${preflight?.agyQuota ? `, 5h ${preflight.agyQuota.fiveHourPct}%` : ''})`);
      }
    }
    writeState(stateDir, {
      status: 'running',
      task: task.id,
      step: isAgy ? 'agy session' : 'opencode session',
      provider: cfg.provider,
      model,
      ...(steppedDownFrom ? { steppedDownFrom } : {}),
      yen: { total, day, task: 0 }
    });
    await sendTelegramPing(cfg, `Agent task started: ${task.id || '(unknown)'}\nProvider/model: ${cfg.provider} / ${model}${steppedDownFrom ? ` (stepped down from ${steppedDownFrom})` : ''}`);
    const writeSessionOutput = createSessionConsole({ stateDir, taskId: task.id, provider: cfg.provider });
    let r;
    let accountSwitch = null;
    let copilotAttempts = [];
    let initialLogin = null;
    let governor = null;
    let cu = null;
    let u = null;
    let activeModel = model;
    let runCostUsd = 0;
    let yen = 0;
    let taskYen = 0;
    let runRecord = null;
    let tokensRecord = null;
    let baseDiff = { diffFiles: 0, diffLines: 0 };
    const notifyTaskEnd = (result, commit = null, detail = '') => {
      const lines = [
        `Agent task ended: ${task.id || '(unknown)'}`,
        `Result: ${result}`,
        `Commit: ${commit || 'none'}`,
        `Premium requests: ${cu?.premiumRequests ?? 0}`,
        `Model: ${activeModel}`,
        `Cost: $${runCostUsd.toFixed(4)} (${taskYen} yen)`,
        `Lesson: ${u?.lesson || 'none'}`
      ];
      if (detail) lines.push(`Detail: ${detail}`);
      return sendTelegramPing(cfg, lines.join('\n'));
    };
    const maxTransientRetries = Math.max(0, Number(cfg.maxTransientRetries ?? 2) || 0);
    const runOpenCodeAttempt = async (attemptModel, attemptPrompt) => {
      let opencodeSessionId = '';
      const liveLogPath = path.join(stateDir, 'opencode-live.jsonl');
      writeState(stateDir, {
        status: 'running', task: task.id, step: 'starting opencode',
        provider: cfg.provider, model: attemptModel, yen: { total, day, task: 0 }
      });
      const attemptGovernor = createSessionGovernor({
        provider: cfg.provider,
        model: attemptModel,
        caps: cfg.caps,
        yenPerUsd: cfg.yenPerUsd || 150,
        maxTurns: cfg.maxTurns ?? 24,
        maxRepeatErrors: cfg.maxRepeatErrors ?? 3,
        maxSessionMs: (cfg.maxSessionMinutes ?? 20) * 60_000,
        maxIdleMs: (cfg.maxIdleMinutes ?? 5) * 60_000,
        offPeak: !isPeak(new Date()),
        price: cfg.price,
        onStep: (gs) => writeState(stateDir, {
          status: 'running', task: task.id, step: `step ${gs.steps}/${cfg.maxTurns ?? 24}`,
          provider: cfg.provider, model: attemptModel, ...(opencodeSessionId ? { opencodeSessionId } : {}),
          yen: { total: total + gs.yen, day: day + gs.yen, task: Math.round(gs.yen * 100) / 100 }
        })
      });
      const out = await runOpenCode(cfg, attemptModel, attemptPrompt, writeSessionOutput, attemptGovernor, liveLogPath, (sid) => {
        opencodeSessionId = sid;
        writeState(stateDir, {
          status: 'running', task: task.id, step: `step ${attemptGovernor.state.steps}/${cfg.maxTurns ?? 24}`,
          provider: cfg.provider, model: attemptModel, opencodeSessionId: sid,
          yen: { total: total + attemptGovernor.state.yen, day: day + attemptGovernor.state.yen, task: Math.round(attemptGovernor.state.yen * 100) / 100 }
        });
      });
      return { res: out, gov: attemptGovernor };
    };
    for (let transientAttempt = 0; ; transientAttempt++) {
    if (isCli) {
      initialLogin = await activeCopilotLogin(cfg);
      cfg.usageDir = stateDir;
      cfg.onCopilotSession = (copilotSessionId) => writeState(stateDir, {
        status: 'running', task: task.id, step: 'Copilot CLI session', provider: cfg.provider, model, copilotSessionId, yen: { total, day }
      });
      const attempt = await runCopilotWithFallback(
        cfg, model, prompt, (runCfg, runModel, runPrompt) => runCopilot(runCfg, runModel, runPrompt, writeSessionOutput), fetch, console.log,
        (login) => sendTelegramPing(cfg, `Copilot account switch: active account is ${login}; retrying task ${task.id || '(unknown)'}.`)
      );
      r = attempt.result;
      copilotAttempts = attempt.attempts;
      accountSwitch = attempt.switchedAccount;
      if (attempt.switchError) console.error(`Copilot account switch was not completed: ${attempt.switchError}`);
      recordCopilotUsage(stateDir, copilotAttempts, initialLogin, accountSwitch);
    } else if (isAgy) {
      const liveLogPath = path.join(stateDir, 'opencode-live.jsonl');
      const maxAgyTurns = Math.max(Number(cfg.maxTurns) || 0, 160);
      let agySessionId = '';
      governor = createSessionGovernor({
        provider: cfg.provider,
        model,
        caps: cfg.caps,
        yenPerUsd: cfg.yenPerUsd || 150,
        maxTurns: maxAgyTurns,
        maxRepeatErrors: cfg.maxRepeatErrors ?? 3,
        maxSessionMs: (cfg.maxSessionMinutes ?? 45) * 60_000,
        maxIdleMs: (cfg.maxIdleMinutes ?? 5) * 60_000,
        offPeak: !isPeak(new Date()),
        price: cfg.price,
        onStep: (gs) => writeState(stateDir, {
          status: 'running', task: task.id, step: `step ${gs.steps}/${maxAgyTurns}`,
          provider: cfg.provider, model, ...(agySessionId ? { opencodeSessionId: agySessionId } : {}),
          yen: { total, day, task: 0 }
        })
      });
      r = await runAgy(cfg, model, prompt, writeSessionOutput, governor, liveLogPath, (sid) => {
        agySessionId = sid;
        writeState(stateDir, {
          status: 'running', task: task.id, step: `step ${governor.state.steps}/${maxAgyTurns}`,
          provider: cfg.provider, model, opencodeSessionId: sid, yen: { total, day, task: 0 }
        });
      });
    } else {
      const first = await runOpenCodeAttempt(model, prompt);
      r = first.res;
      governor = first.gov;
    }
    cu = isCli ? parseCopilotUsage(r.out) : null;
    const au = isAgy ? parseAgyUsage(r.out) : null;
    if (isAgy && au && governor?.state && au.input_tokens === 0 && au.cache_read_tokens === 0 && au.output_tokens === 0) {
      const gs = governor.state;
      au.input = gs.inputMiss;
      au.inputMiss = gs.inputMiss;
      au.cacheRead = gs.cacheRead;
      au.output = gs.output;
      au.reasoning = gs.reasoning;
      au.visibleOutput = Math.max(0, gs.output - gs.reasoning);
      au.input_tokens = gs.inputMiss;
      au.output_tokens = gs.output;
      au.thinking_tokens = gs.reasoning;
      au.cache_read_tokens = gs.cacheRead;
      au.steps = Math.max(au.steps, gs.steps);
    }
    u = isCli
      ? { input: 0, inputMiss: 0, output: 0, visibleOutput: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, steps: 0, lesson: cu?.lesson || '' }
      : isAgy
        ? au
        : parseUsage(r.out);
    activeModel = cu?.model || au?.model || model;
    const peakNow = isPeak(new Date());
    runCostUsd = (isCli || isAgy) ? 0 : costUsd({
      provider: cfg.provider,
      model: activeModel,
      input: u.input + u.cacheRead + u.cacheWrite,
      inputMiss: u.inputMiss,
      output: u.output,
      reasoning: u.reasoning,
      cacheRead: u.cacheRead,
      cacheWrite: u.cacheWrite,
      offPeak: !peakNow,
      price: cfg.price
    });
    yen = runCostUsd * (cfg.yenPerUsd || 150);
    taskYen = Math.round(yen * 100) / 100;
    total += yen; day += yen;
    const repo = cfg.projectLabel || (path.basename(cfg.repoDir).toLowerCase() === 'staging' ? path.basename(path.dirname(cfg.repoDir)) : path.basename(cfg.repoDir));
    tokensRecord = {
      in: u.input,
      inputMiss: u.inputMiss,
      cacheRead: u.cacheRead,
      cacheWrite: u.cacheWrite,
      out: u.output,
      reasoning: u.reasoning,
      visibleOutput: u.visibleOutput,
      ...(isAgy ? {
        input_tokens: au?.input_tokens ?? 0,
        output_tokens: au?.output_tokens ?? 0,
        thinking_tokens: au?.thinking_tokens ?? 0,
        cache_read_tokens: au?.cache_read_tokens ?? 0
      } : {})
    };
    baseDiff = cu ? { diffFiles: cu.filesModified?.length || 0, diffLines: (cu.linesAdded || 0) + (cu.linesRemoved || 0) } : { diffFiles: 0, diffLines: 0 };
    runRecord = {
      ts: new Date().toISOString(), task: task.id, taskId: task.id, projectId: cfg.projectId || undefined, project: repo, repo, repoDir: cfg.repoDir,
      runner: 'hub-agent', experiment: cfg.experiment || process.env.TOKEN_EXPERIMENT || undefined,
      provider: cfg.provider, model: activeModel, ...(steppedDownFrom ? { steppedDownFrom, steppedDownReason } : {}), features: activeFeatures, route: cfg.route || undefined,
      thinking: inferThinkingMode(cfg.provider, activeModel, cfg), peak: peakNow,
      premiumRequests: cu ? cu.premiumRequests : undefined, accountSwitch, sessionId: r.sessionId,
      tokens: tokensRecord,
      costUsd: Math.round(runCostUsd * 1e6) / 1e6,
      yen: taskYen,
      steps: u.steps,
      requests: cfg.provider === 'copilot' ? Math.max(1, u.steps) : undefined, durationMs: r.ms, lesson: u.lesson
    };
    const tail = (value) => String(value ?? '').slice(-4000);
    let escalatedPro = false;
    const shouldEscalatePro = !isCli && cfg.provider === 'deepseek' && cfg.escalateOnFail === true
      && model.includes('flash') && (r.code !== 0 || governor?.state.aborted)
      && governor?.state.aborted?.failureStage !== 'budget'
      && !isTransientFailure(`${governor?.state.aborted?.reason || ''}\n${tail(r.stderr)}`);
    if (shouldEscalatePro) {
      const proModel = cfg.proModel || 'deepseek/pro-low';
      const capDecision = decide({ spent: { task: taskYen, day, total }, caps: cfg.caps, estNext: 20, offPeakOnly: cfg.offPeakOnly, peak: isPeak(new Date()) });
      if (capDecision.action === 'continue') {
        escalatedPro = true;
        const firstMetrics = computeRunMetrics({ tokens: tokensRecord, steps: u.steps, durationMs: r.ms, costUsdValue: runCostUsd, costYen: yen, ...baseDiff });
        fs.appendFileSync(runsFile, JSON.stringify({ ...runRecord, metrics: firstMetrics, result: 'fail', failureStage: governor?.state.aborted?.failureStage || 'task', checkStatus: 'not-recorded', error: governor?.state.aborted?.reason || `exit ${r.code}`, attempt: 1 }) + '\n');
        const handoffNote = `Previous Flash attempt (${u.steps} steps, $${runCostUsd.toFixed(4)}) stopped (${governor?.state.aborted?.reason || `exit ${r.code}`}). Last note: ${u.lesson || 'none'}. Pick up from the scouted files above and finish the task.`;
        console.log(`[escalate] Retrying ${task.id} with ${proModel}`);
        await sendTelegramPing(cfg, `Escalating ${task.id} to ${proModel} after Flash stopped (${governor?.state.aborted?.reason || `exit ${r.code}`}).`);
        model = proModel;
        const retry = await runOpenCodeAttempt(proModel, buildPrompt(tpl, cfg.repoDir, task.line, `${scoutBrief}\n\n${handoffNote}`.trim()));
        r = retry.res;
        governor = retry.gov;
        const ru = parseUsage(r.out);
        const retryUsd = costUsd({
          provider: cfg.provider, model: proModel,
          input: ru.input + ru.cacheRead + ru.cacheWrite, inputMiss: ru.inputMiss,
          output: ru.output, reasoning: ru.reasoning, cacheRead: ru.cacheRead, cacheWrite: ru.cacheWrite,
          offPeak: !isPeak(new Date()), price: cfg.price
        });
        const retryYen = retryUsd * (cfg.yenPerUsd || 150);
        total += retryYen; day += retryYen;
        activeModel = proModel;
        runCostUsd = retryUsd;
        yen = retryYen;
        taskYen = Math.round(retryYen * 100) / 100;
        u.input = ru.input; u.inputMiss = ru.inputMiss; u.output = ru.output; u.visibleOutput = ru.visibleOutput;
        u.reasoning = ru.reasoning; u.cacheRead = ru.cacheRead; u.cacheWrite = ru.cacheWrite; u.steps = ru.steps; u.lesson = ru.lesson;
        tokensRecord.in = ru.input; tokensRecord.inputMiss = ru.inputMiss; tokensRecord.cacheRead = ru.cacheRead;
        tokensRecord.cacheWrite = ru.cacheWrite; tokensRecord.out = ru.output; tokensRecord.reasoning = ru.reasoning; tokensRecord.visibleOutput = ru.visibleOutput;
        runRecord.model = proModel;
        runRecord.thinking = inferThinkingMode(cfg.provider, proModel, cfg);
        runRecord.tokens = { ...tokensRecord };
        runRecord.costUsd = Math.round(retryUsd * 1e6) / 1e6;
        runRecord.yen = Math.round(retryYen * 100) / 100;
        runRecord.steps = ru.steps;
        runRecord.durationMs = r.ms;
        runRecord.lesson = ru.lesson;
        runRecord.attempt = 2;
      }
    }
    if (isAgy && au?.status === 'SUCCESS' && governor?.state.aborted?.reason?.startsWith('Turn cap reached')) {
      governor.state.aborted = null;
    }
    if ((r.code !== 0 && !(isAgy && au?.status === 'SUCCESS')) || governor?.state.aborted) {
      const aborted = governor?.state.aborted;
      const failureStage = aborted?.failureStage || 'task';
      let nextStatus = aborted?.status || 'halted';
      let reason = aborted?.reason || `Agent command exited with code ${r.code}.`;
      const stderr = tail(r.stderr);
      let pauseMeta = {};
      if (isAgy && !aborted && r.code !== 0) {
        let quota = null;
        try {
          const rawQuota = execHidden(resolveAgyCommand(), ['usage', '--json'], { cwd: cfg.repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 });
          quota = parseAgyUsageQuota(rawQuota, model);
        } catch { /* best-effort quota check */ }
        const minFiveHour = Number(cfg.minAgyFiveHourPct ?? 5) || 0;
        const minWeekly = Number(cfg.minAgyWeeklyPct ?? 5) || 0;
        const lowQuota = quota && (quota.fiveHourPct < minFiveHour || quota.weeklyPct < minWeekly);
        const quotaMsg = isAllowanceFailure(`${reason}\n${stderr}\n${tail(r.out)}`) || /quota|5[- ]?hour|rate[ _-]?limit|\b429\b/i.test(`${stderr}\n${tail(r.out)}`);
        if (lowQuota || quotaMsg) {
          nextStatus = 'paused';
          pauseMeta = {
            pauseKind: 'agy-quota',
            resumeAfter: quota?.fiveHourReset || null,
            quota: quota || null
          };
          if (lowQuota) {
            reason = `Antigravity quota exhausted mid-task: 5h ${quota.fiveHourPct}% / weekly ${quota.weeklyPct}%.`;
          }
        }
      }
      const idleRetry = features.idleTimeoutRetry
        && aborted?.failureStage === 'loop-breaker'
        && /Session idle timeout/i.test(reason)
        && nextStatus !== 'paused'
        && transientAttempt === 0
        && !fs.existsSync(stopFile);
      const transient = idleRetry || (!aborted && nextStatus !== 'paused' && isTransientFailure(`${reason}\n${stderr}`));
      const maxRetries = idleRetry ? Math.max(1, maxTransientRetries) : maxTransientRetries;
      if (shouldRetryTransientFailure({ transient, attempt: transientAttempt, maxRetries, stopFileExists: fs.existsSync(stopFile) })) {
        const waitMs = 15_000 * (transientAttempt + 1);
        console.log(`${idleRetry ? 'Idle timeout' : 'Transient error'} on ${task.id}, retrying (${transientAttempt + 1}/${maxRetries}) in ${waitMs / 1000}s...`);
        writeState(stateDir, {
          status: 'running',
          task: task.id,
          step: `transient retry ${transientAttempt + 1}/${maxTransientRetries}`,
          provider: cfg.provider,
          model: activeModel,
          yen: { total, day, task: taskYen }
        });
        await new Promise((res) => setTimeout(res, waitMs));
        continue;
      }
      const metrics = computeRunMetrics({ tokens: tokensRecord, steps: u.steps, durationMs: r.ms, costUsdValue: runCostUsd, costYen: yen, ...baseDiff });
      writeState(stateDir, {
        status: nextStatus,
        ...pauseMeta,
        task: task.id,
        step: nextStatus === 'paused' ? (pauseMeta.pauseKind === 'agy-quota' ? 'quota paused' : 'cap paused') : 'task failed',
        reason,
        failure: { stage: failureStage, exitCode: r.code, stderr, transient },
        yen: { total, day, task: taskYen }
      });
      fs.appendFileSync(runsFile, JSON.stringify({ ...runRecord, metrics, result: nextStatus === 'paused' ? 'paused' : 'fail', failureStage, checkStatus: 'not-recorded', error: reason, stderr: stderr || undefined }) + '\n');
      await notifyTaskEnd(nextStatus, null, `${reason}\nRespond with /agent retry ${task.id}, /agent skip ${task.id}, or /agent stop.`);
      return nextStatus === 'paused' ? 0 : 1;
    }
    break;
    }

    let taskCommit = null;
    let deliveredCommit = null;
    let reviewError = null;
    let checks = [];
    let files = [];
    let checksPassed = false;
    let stage = 'checks';
    let noDiff = false;
    try {
      files = changedTaskFiles(cfg.repoDir);
      checks = runRequiredTaskChecks(cfg.repoDir, files);
      checksPassed = true;
      if (files.length === 0) {
        // HYDRO-TIMELAPSE-1: a successful run that changed no files (diagnosis,
        // plan-only, or the agent concluded nothing needed doing) is a valid
        // outcome, not a failed commit. Record it honestly and keep going.
        noDiff = true;
        markLocalTaskDone(cfg.repoDir, task.id, 'Agent finished with no code change to stage.');
      } else {
        stage = 'commit';
        taskCommit = commitStagedTask(cfg.repoDir, task.id);
        console.log(`staged commit: ${taskCommit}`);
        if (cfg.skipReview || (features.skipBlockingReview && cfg.autoPushMain)) console.log(cfg.autoPushMain ? 'Review capture skipped when autoPushMain is enabled.' : 'Review capture skipped for a project without the Hub review integration.');
        else reviewError = await captureReviewBestEffort(() => captureReview(cfg, taskCommit));
        stage = 'delivery';
        if (cfg.autoPushMain) deliveredCommit = deliverStagedTaskToMain(cfg.repoDir, taskCommit, task.id, stateDir, cfg.deliveryRepoDir);
        markLocalTaskDone(cfg.repoDir, task.id, cfg.autoPushMain ? undefined : 'Completed after checks passed.');
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const commandFailure = commandFailureDetails(error);
      const exitDetail = [
        commandFailure.exitCode === null ? '' : `exit code ${commandFailure.exitCode}`,
        commandFailure.errorCode ? `error code ${commandFailure.errorCode}` : '',
        commandFailure.signal ? `signal ${commandFailure.signal}` : ''
      ].filter(Boolean).join(', ');
      const pendingDelivery = Boolean(taskCommit && cfg.autoPushMain);
      const failureStage = pendingDelivery ? 'delivery' : stage;
      const checkStatus = checksPassed ? 'passed' : (stage === 'checks' ? 'failed' : 'not-recorded');
      const diffStats = taskCommit ? commitDiffStats(cfg.repoDir, taskCommit) : baseDiff;
      const metrics = computeRunMetrics({ tokens: tokensRecord, steps: u.steps, durationMs: r.ms, costUsdValue: runCostUsd, costYen: yen, ...diffStats });
      const reason = `${pendingDelivery ? 'main delivery failed' : 'task checks or commit failed'}: ${detail}${exitDetail ? ` (${exitDetail})` : ''}`;
      const currentState = readJson(path.join(stateDir, 'state.json'), {});
      writeState(stateDir, {
        ...currentState,
        status: 'halted', task: task.id, step: pendingDelivery ? 'main delivery' : 'required checks',
        reason, failure: { stage: failureStage, ...commandFailure },
        ...(pendingDelivery ? { deliveryPending: true, stagedCommit: taskCommit } : {}),
        yen: { total, day, task: taskYen }
      });
      fs.appendFileSync(runsFile, JSON.stringify({ ...runRecord, metrics, result: pendingDelivery ? 'delivery-failed' : 'fail', failureStage, checkStatus, error: reason, stderr: commandFailure.output || undefined, stagedCommit: taskCommit || undefined }) + '\n');
      console.error(reason);
      await notifyTaskEnd('halted', taskCommit, `${reason}\nRespond with /agent retry ${task.id}, /agent skip ${task.id}, or /agent stop.`);
      return 1;
    }
    const finalCommit = deliveredCommit ?? taskCommit;
    const diffStats = taskCommit ? commitDiffStats(cfg.repoDir, taskCommit) : baseDiff;
    const metrics = computeRunMetrics({ tokens: tokensRecord, steps: u.steps, durationMs: r.ms, costUsdValue: runCostUsd, costYen: yen, ...diffStats });
    fs.appendFileSync(runsFile, JSON.stringify({ ...runRecord, metrics, commit: finalCommit, stagedCommit: taskCommit, result: 'done', noDiff: noDiff || undefined, failureStage: null, checkStatus: 'passed', checks, lesson: u.lesson, reviewError: reviewError || undefined }) + '\n');
    writeState(stateDir, { status: 'running', task: task.id, step: noDiff ? 'no file change needed' : (deliveredCommit ? 'delivered to main' : 'checks passed'), commit: finalCommit, yen: { total, day, task: taskYen } });
    await notifyTaskEnd('done', finalCommit, [...(noDiff ? ['no file change needed'] : []), ...checks, ...(reviewError ? [reviewError] : [])].join('; '));
    if (features.designPreviewHook) runDesignPreviewBestEffort(cfg, task, u.lesson || '', files);
    if (features.autoRestartHub && deliveredCommit) syncAndRestartHubBestEffort(cfg, task.id);
    if (breaker.record(r.code === 0)) {
      const reason = `${breaker.fails} failures in a row`;
      writeState(stateDir, { status: 'halted', task: task.id, reason, yen: { total, day } });
      console.log('breaker halted');
      await sendTelegramPing(cfg, `Agent breaker halted after task ${task.id || '(unknown)'}: ${reason}.`);
      return 1;
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => process.exit(c));
}
