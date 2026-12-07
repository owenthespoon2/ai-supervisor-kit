#!/usr/bin/env node
// hub-agent runner: one fresh `opencode run` session per BOARD task.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { costUsd } from './pricing.mjs';
import { isPeak } from './schedule.mjs';
import { decide } from './caps.mjs';
import { pickTask } from './pick-task.mjs';
import { makeBreaker } from './breaker.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

export function parseArgs(argv) {
  const a = { dryRun: false, stop: false, config: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') a.dryRun = true;
    else if (argv[i] === '--stop') a.stop = true;
    else if (argv[i] === '--config') a.config = argv[++i];
  }
  return a;
}

export function loadConfig(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }

export function buildPrompt(tpl, repo, taskLine) {
  return tpl.replace('{{REPO}}', repo).replace('{{TASK}}', taskLine.trim());
}

// Sum token usage from `opencode run --format json` output (one JSON event per line).
// Defensive: any event carrying a `tokens` object {input, output, cache:{read,write}} counts once (step-finish events).
export function parseUsage(out) {
  const u = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, steps: 0 };
  let lastText = '';
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    let ev; try { ev = JSON.parse(line); } catch { continue; }
    const part = ev.part || ev;
    const t = part.tokens;
    if (t && typeof t === 'object' && (part.type === 'step-finish' || part.type === 'step_finish' || ev.type === 'step_finish')) {
      u.input += t.input || 0; u.output += (t.output || 0) + (t.reasoning || 0);
      u.cacheRead += t.cache?.read || 0; u.cacheWrite += t.cache?.write || 0; u.steps++;
    }
    if (part.type === 'text' && part.text) lastText = part.text;
  }
  const lesson = lastText.trim().split(/\r?\n/).filter(Boolean).pop() || '';
  return { ...u, lesson: lesson.slice(0, 240) };
}

// Parse `copilot -p ... --output-format json` JSONL: assistant events carry "model", last line is the result event.
export function parseCopilotUsage(out) {
  const r = { premiumRequests: 0, model: '', linesAdded: 0, linesRemoved: 0, filesModified: [], exitCode: null };
  for (const line of String(out).split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    let ev; try { ev = JSON.parse(line); } catch { continue; }
    if (typeof ev.model === 'string' && ev.model) r.model = ev.model;
    else if (typeof ev.data?.model === 'string' && ev.data.model) r.model = ev.data.model;
    if (ev.type === 'result') {
      r.exitCode = ev.exitCode ?? null;
      const u = ev.usage || {};
      r.premiumRequests = u.premiumRequests || 0;
      r.linesAdded = u.codeChanges?.linesAdded || 0; r.linesRemoved = u.codeChanges?.linesRemoved || 0;
      r.filesModified = u.codeChanges?.filesModified || [];
    }
  }
  return r;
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

export function collectProcessOutput(child, startedAt = Date.now(), write = (chunk) => process.stdout.write(chunk)) {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      resolve({ code, out, ms: Date.now() - startedAt });
    };
    const capture = (chunk) => {
      const text = chunk.toString();
      out += text;
      write(text);
    };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    child.on('close', finish);
    child.on('error', () => finish(-1));
  });
}

/** Model for a task: DESIGN- tasks use config.designModel, else config.model (default auto). */
export function copilotModel(cfg, taskId) {
  if (/^DESIGN-/.test(taskId || '')) return cfg.designModel || 'gpt-6-luna';
  return cfg.model || 'auto';
}

function runCopilot(cfg, model, prompt) {
  if (process.platform === 'win32') prompt = '"' + shellSafePrompt(prompt) + '"';
  const sessionId = randomUUID();
  const usageDir = cfg.usageDir || path.resolve('.');
  fs.mkdirSync(usageDir, { recursive: true });
  const usageFile = path.join(usageDir, `copilot-usage-${sessionId}.json`);
  cfg.onCopilotSession?.(sessionId);
  const t0 = Date.now();
  const p = spawn('copilot', ['-p', prompt, '--model', model, '--session-id', sessionId, '--usage-output-file', usageFile, '--output-format', 'json', '--no-ask-user', '--allow-all'], { cwd: cfg.repoDir, shell: process.platform === 'win32' });
  return collectProcessOutput(p, t0).then((result) => ({ ...result, sessionId, usageFile }));
}

const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
const writeState = (dir, s) => fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ ...s, pid: process.pid, updated: new Date().toISOString() }, null, 2));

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

export async function runCopilotWithFallback(cfg, model, prompt, run = runCopilot, request = fetch, log = console.log, onAccountSwitch = async () => {}) {
  const first = await run(cfg, model, prompt);
  if (first.code === 0 || !isAllowanceFailure(first.out)) return { result: first, attempts: [first], switchedAccount: null, switchError: null };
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
  const branch = execFileSync('git', ['branch', '--show-current'], { cwd: repoDir, encoding: 'utf8' }).trim();
  if (branch !== 'staging') throw new Error(`Refusing to commit overnight work on branch "${branch}", not staging.`);
  execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' });
  const changed = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repoDir, encoding: 'utf8' }).trim();
  if (!changed) throw new Error(`Task ${taskId || 'unknown'} finished without a staged change to commit.`);
  execFileSync('git', ['commit', '-m', `feat(agent): ${taskId || 'task'} staged task`, '-m', 'Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>'], { cwd: repoDir, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

async function captureReview(cfg, commit) {
  const endpoint = cfg.reviewApiUrl || 'http://127.0.0.1:5173/api/ai/agent';
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'captureReview', commit })
  });
  if (!response.ok) throw new Error(`Screenshot capture returned HTTP ${response.status}.`);
}

function runOpenCode(cfg, model, prompt) {
  if (process.platform === 'win32') prompt = '"' + shellSafePrompt(prompt) + '"';
  const t0 = Date.now();
  const p = spawn('opencode', ['--standalone', 'run', '--format', 'json', '--auto', '-m', model, prompt], { cwd: cfg.repoDir, shell: process.platform === 'win32' });
  return collectProcessOutput(p, t0);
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

  const tpl = fs.readFileSync(path.join(here, 'prompts', 'task.md'), 'utf8');
  const runsFile = path.join(stateDir, 'runs.jsonl');
  const breaker = makeBreaker(cfg.maxFails || 3);
  const today = new Date().toISOString().slice(0, 10);
  const runs = fs.existsSync(runsFile) ? fs.readFileSync(runsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  let total = runs.reduce((s, r) => s + (r.yen || 0), 0);
  let day = runs.filter((r) => (r.ts || '').startsWith(today)).reduce((s, r) => s + (r.yen || 0), 0);
  const avg = runs.length ? total / runs.length : 100; // yen estimate per task step

  for (;;) {
    cfg = loadConfig(args.config); // re-read: caps can be raised mid-task
    if (fs.existsSync(stopFile)) { writeState(stateDir, { status: 'stopped', yen: { total, day } }); console.log('stopped'); return 0; }
    const board = fs.readFileSync(path.join(cfg.repoDir, 'BOARD.md'), 'utf8');
    const task = pickTask(board, cfg.taskId);
    if (!task) { writeState(stateDir, { status: 'idle', reason: 'no open task', yen: { total, day } }); console.log('no open task'); return 0; }
    if (!task.id && !args.dryRun) { writeState(stateDir, { status: 'halted', reason: 'open BOARD task has no task ID', yen: { total, day } }); console.error('open BOARD task has no task ID'); return 1; }
    const prompt = buildPrompt(tpl, cfg.repoDir, task.line);
    const isCli = cfg.provider === 'copilot-cli';
    const model = isCli ? copilotModel(cfg, task.id) : cfg.model;
    const estNext = cfg.provider === 'copilot' || isCli ? 0 : avg;
    const d = decide({ spent: { task: 0, day, total }, caps: cfg.caps, estNext, offPeakOnly: cfg.offPeakOnly, peak: isPeak(new Date()) });

    if (args.dryRun) {
      console.log(`DRY RUN (no model called)\ntask: ${task.id} (BOARD.md line ${task.lineNo})\nprovider/model: ${cfg.provider} / ${model}`);
      console.log(`estimated cost: ~${Math.round(estNext)} yen (avg of ${runs.length} past runs, default 100); spent day ${Math.round(day)} / total ${Math.round(total)}; caps ${JSON.stringify(cfg.caps)}`);
      console.log(`peak now: ${isPeak(new Date())}; decision: ${d.action}${d.reason ? ' - ' + d.reason : ''}`);
      console.log(`command: ${cfg.provider === 'copilot-cli' ? `copilot -p "<prompt>" --model ${model} --output-format json --no-ask-user --allow-all` : `opencode --standalone run --format json --auto -m ${model} "<prompt>"`}\n--- prompt ---\n${prompt}`);
      return 0;
    }
    if (d.action === 'pause') {
      writeState(stateDir, { status: 'paused', task: task.id, reason: d.reason, yen: { total, day } });
      console.log('paused:', d.reason);
      await sendTelegramPing(cfg, `Agent paused before task ${task.id || '(unknown)'}: ${d.reason}`);
      return 0;
    }

    try {
      const branch = execFileSync('git', ['branch', '--show-current'], { cwd: cfg.repoDir, encoding: 'utf8' }).trim();
      const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: cfg.repoDir, encoding: 'utf8' }).trim();
      if (branch !== 'staging' || dirty) {
        const reason = branch !== 'staging' ? `refusing overnight work on branch "${branch}", not staging` : 'staging worktree is not clean';
        writeState(stateDir, { status: 'halted', task: task.id, reason, yen: { total, day } });
        console.error(reason);
        return 1;
      }
    } catch (error) {
      const reason = `could not verify the staging worktree: ${error instanceof Error ? error.message : String(error)}`;
      writeState(stateDir, { status: 'halted', task: task.id, reason, yen: { total, day } });
      console.error(reason);
      return 1;
    }

    writeState(stateDir, { status: 'running', task: task.id, step: 'opencode session', provider: cfg.provider, model, yen: { total, day } });
    await sendTelegramPing(cfg, `Agent task started: ${task.id || '(unknown)'}\nProvider/model: ${cfg.provider} / ${model}`);
    let r;
    let accountSwitch = null;
    let copilotAttempts = [];
    let initialLogin = null;
    if (isCli) {
      initialLogin = await activeCopilotLogin(cfg);
      cfg.usageDir = stateDir;
      cfg.onCopilotSession = (copilotSessionId) => writeState(stateDir, {
        status: 'running', task: task.id, step: 'Copilot CLI session', provider: cfg.provider, model, copilotSessionId, yen: { total, day }
      });
      const attempt = await runCopilotWithFallback(
        cfg, model, prompt, runCopilot, fetch, console.log,
        (login) => sendTelegramPing(cfg, `Copilot account switch: active account is ${login}; retrying task ${task.id || '(unknown)'}.`)
      );
      r = attempt.result;
      copilotAttempts = attempt.attempts;
      accountSwitch = attempt.switchedAccount;
      if (attempt.switchError) console.error(`Copilot account switch was not completed: ${attempt.switchError}`);
      recordCopilotUsage(stateDir, copilotAttempts, initialLogin, accountSwitch);
    } else r = await runOpenCode(cfg, model, prompt);
    const cu = isCli ? parseCopilotUsage(r.out) : null;
    const u = isCli ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, steps: 0, lesson: 'Read only the task line and named files; report the exact diff and smallest check.' } : parseUsage(r.out);
    const yen = isCli ? 0 : costUsd({ provider: cfg.provider, input: u.input, output: u.output, cacheRead: u.cacheRead, offPeak: !isPeak(new Date()) }) * (cfg.yenPerUsd || 150);
    const notifyTaskEnd = (result, commit = null, detail = '') => {
      const lines = [
        `Agent task ended: ${task.id || '(unknown)'}`,
        `Result: ${result}`,
        `Commit: ${commit || 'none'}`,
        `Premium requests: ${cu?.premiumRequests ?? 0}`,
        `Model: ${cu?.model || model}`,
        `Lesson: ${u.lesson || 'none'}`
      ];
      if (detail) lines.push(`Detail: ${detail}`);
      return sendTelegramPing(cfg, lines.join('\n'));
    };
    let boardAfter = fs.readFileSync(path.join(cfg.repoDir, 'BOARD.md'), 'utf8');
    let blocked = false;
    const escapedTaskId = task.id?.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const remainsOpen = task.id
      ? new RegExp(`^\\s*- \\[ \\] \\*\\*${escapedTaskId}(?:\\s|\\*|:)`, 'm').test(boardAfter)
      : boardAfter.includes(task.line);
    if (r.code === 0 && remainsOpen) {
      blocked = blockStillOpenTask(cfg.repoDir, task.id, 'run ended ok but the task is still open on the board');
      if (!blocked) {
        const reason = `task ${task.id || '(unknown)'} remained open and could not be marked blocked safely`;
        writeState(stateDir, { status: 'halted', task: task.id, reason, yen: { total, day } });
        console.error(reason);
        await notifyTaskEnd('halted', null, reason);
        return 1;
      }
      console.log(`blocked ${task.id}: run ended ok but the task is still open on the board`);
      boardAfter = fs.readFileSync(path.join(cfg.repoDir, 'BOARD.md'), 'utf8');
    }
    const ok = r.code === 0 && !blocked && !remainsOpen;
    total += yen; day += yen;
    let commit = null;
    if (r.code === 0 && (ok || blocked)) {
      try {
        commit = commitStagedTask(cfg.repoDir, task.id);
        console.log(`staged commit: ${commit}`);
        try {
          if (cfg.skipReview) console.log('Review capture skipped for a project without the Hub review integration.');
          else await captureReview(cfg, commit);
        }
        catch (error) {
          const reason = `review screenshot capture failed: ${error instanceof Error ? error.message : String(error)}`;
          writeState(stateDir, { status: 'halted', task: task.id, commit, reason, yen: { total, day } });
          console.error(`${reason} (${commit})`);
          await notifyTaskEnd('done (review capture failed)', commit, reason);
          return 1;
        }
      } catch (error) {
        const reason = `staging commit failed: ${error instanceof Error ? error.message : String(error)}`;
        writeState(stateDir, { status: 'halted', task: task.id, reason, yen: { total, day } });
        console.error(reason);
        await notifyTaskEnd('halted (staging commit failed)', null, reason);
        return 1;
      }
    }
    fs.appendFileSync(runsFile, JSON.stringify({ ts: new Date().toISOString(), task: task.id, provider: cfg.provider, model: cu?.model || model, premiumRequests: cu ? cu.premiumRequests : undefined, accountSwitch, commit, tokens: { in: u.input, out: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite }, yen: Math.round(yen * 100) / 100, requests: cfg.provider === 'copilot' ? Math.max(1, u.steps) : undefined, durationMs: r.ms, result: ok ? 'done' : blocked ? 'blocked' : 'fail', lesson: u.lesson }) + '\n');
    await notifyTaskEnd(ok ? 'done' : blocked ? 'blocked' : 'fail', commit);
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
