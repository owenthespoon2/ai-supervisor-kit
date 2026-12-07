#!/usr/bin/env node
// hub-agent runner: one fresh `opencode run` session per BOARD task.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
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

/** Model for a task: DESIGN- tasks use config.designModel, else config.model (default auto). */
export function copilotModel(cfg, taskId) {
  if (/^DESIGN-/.test(taskId || '')) return cfg.designModel || 'gpt-6-luna';
  return cfg.model || 'auto';
}

function runCopilot(cfg, model, prompt) {
  if (process.platform === 'win32') prompt = '"' + shellSafePrompt(prompt) + '"';
  return new Promise((resolve) => {
    const t0 = Date.now(); let out = '';
    const p = spawn('copilot', ['-p', prompt, '--model', model, '--output-format', 'json', '--no-ask-user', '--allow-all-tools'], { cwd: cfg.repoDir, shell: process.platform === 'win32' });
    p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', () => {});
    p.on('close', (code) => resolve({ code, out, ms: Date.now() - t0 }));
    p.on('error', () => resolve({ code: -1, out, ms: Date.now() - t0 }));
  });
}

const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
const writeState = (dir, s) => fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ ...s, updated: new Date().toISOString() }, null, 2));

/** cmd.exe-safe one-line prompt (Windows spawn uses a shell): no newlines, no & | < > ^ " % characters. */
export function shellSafePrompt(prompt) {
  return String(prompt).replace(/\r?\n+/g, ' ').replace(/[&|<>^"%]/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function runOpenCode(cfg, model, prompt) {
  if (process.platform === 'win32') prompt = '"' + shellSafePrompt(prompt) + '"';
  return new Promise((resolve) => {
    const t0 = Date.now(); let out = '';
    const p = spawn('opencode', ['--standalone', 'run', '--format', 'json', '--auto', '-m', model, prompt], { cwd: cfg.repoDir, shell: process.platform === 'win32' });
    p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += ''));
    p.on('close', (code) => resolve({ code, out, ms: Date.now() - t0 }));
    p.on('error', () => resolve({ code: -1, out, ms: Date.now() - t0 }));
  });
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
    const task = pickTask(board);
    if (!task) { writeState(stateDir, { status: 'idle', reason: 'no open task', yen: { total, day } }); console.log('no open task'); return 0; }
    const prompt = buildPrompt(tpl, cfg.repoDir, task.line);
    const isCli = cfg.provider === 'copilot-cli';
    const model = isCli ? copilotModel(cfg, task.id) : cfg.model;
    const estNext = cfg.provider === 'copilot' || isCli ? 0 : avg;
    const d = decide({ spent: { task: 0, day, total }, caps: cfg.caps, estNext, offPeakOnly: cfg.offPeakOnly, peak: isPeak(new Date()) });

    if (args.dryRun) {
      console.log(`DRY RUN (no model called)\ntask: ${task.id} (BOARD.md line ${task.lineNo})\nprovider/model: ${cfg.provider} / ${model}`);
      console.log(`estimated cost: ~${Math.round(estNext)} yen (avg of ${runs.length} past runs, default 100); spent day ${Math.round(day)} / total ${Math.round(total)}; caps ${JSON.stringify(cfg.caps)}`);
      console.log(`peak now: ${isPeak(new Date())}; decision: ${d.action}${d.reason ? ' - ' + d.reason : ''}`);
      console.log(`command: ${cfg.provider === 'copilot-cli' ? `copilot -p "<prompt>" --model ${model} --output-format json --no-ask-user --allow-all-tools` : `opencode --standalone run --format json --auto -m ${model} "<prompt>"`}\n--- prompt ---\n${prompt}`);
      return 0;
    }
    if (d.action === 'pause') { writeState(stateDir, { status: 'paused', task: task.id, reason: d.reason, yen: { total, day } }); console.log('paused:', d.reason); return 0; }

    writeState(stateDir, { status: 'running', task: task.id, step: 'opencode session', provider: cfg.provider, model, yen: { total, day } });
    const r = isCli ? await runCopilot(cfg, model, prompt) : await runOpenCode(cfg, model, prompt);
    const cu = isCli ? parseCopilotUsage(r.out) : null;
    const u = isCli ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, steps: 0, lesson: 'Read only the task line and named files; report the exact diff and smallest check.' } : parseUsage(r.out);
    const yen = isCli ? 0 : costUsd({ provider: cfg.provider, input: u.input, output: u.output, cacheRead: u.cacheRead, offPeak: !isPeak(new Date()) }) * (cfg.yenPerUsd || 150);
    const ok = r.code === 0 && !fs.readFileSync(path.join(cfg.repoDir, 'BOARD.md'), 'utf8').includes(task.line);
    total += yen; day += yen;
    fs.appendFileSync(runsFile, JSON.stringify({ ts: new Date().toISOString(), task: task.id, provider: cfg.provider, model: cu?.model || model, premiumRequests: cu ? cu.premiumRequests : undefined, tokens: { in: u.input, out: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite }, yen: Math.round(yen * 100) / 100, requests: cfg.provider === 'copilot' ? Math.max(1, u.steps) : undefined, durationMs: r.ms, result: ok ? 'done' : 'fail', lesson: u.lesson }) + '\n');
    if (breaker.record(ok)) { writeState(stateDir, { status: 'halted', task: task.id, reason: `${breaker.fails} failures in a row`, yen: { total, day } }); console.log('breaker halted'); return 1; }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => process.exit(c));
}
