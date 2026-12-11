#!/usr/bin/env node
/**
 * Evidence analyzer for hub-agent runs.jsonl.
 * Summarizes pass rate, steps, duration, cache hit %, reasoning %, and tokens/diff-line
 * grouped by model, steppedDownReason, and active feature flags.
 *
 * Usage: node analyze-runs.mjs [--file path/to/runs.jsonl] [--limit 50]
 */
import fs from 'node:fs';

const DEFAULT_FILE = 'C:\\Projects\\spoon-archive\\spoon-archive\\data\\settings\\state\\runs.jsonl';
const args = process.argv.slice(2);
let filePath = DEFAULT_FILE;
let limit = 0;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--file' && args[i + 1]) filePath = args[++i];
  else if (args[i] === '--limit' && args[i + 1]) limit = Number(args[++i]) || 0;
}

if (!fs.existsSync(filePath)) {
  console.error(`File not found: ${filePath}`);
  process.exit(1);
}

let rows = fs.readFileSync(filePath, 'utf8')
  .split(/\r?\n/)
  .filter(Boolean)
  .map((line) => { try { return JSON.parse(line); } catch { return null; } })
  .filter(Boolean);

if (limit > 0) rows = rows.slice(-limit);

function summarize(groupName, list) {
  const done = list.filter((r) => r.result === 'done');
  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  const steps = avg(done.map((r) => Number(r.steps) || 0));
  const durS = avg(done.map((r) => (Number(r.durationMs) || 0) / 1000));
  const cache = avg(done.map((r) => Number(r.metrics?.cacheHitPct)).filter(Number.isFinite));
  const reason = avg(done.map((r) => Number(r.metrics?.reasoningPct)).filter(Number.isFinite));
  const tokPerLine = avg(done.map((r) => Number(r.metrics?.tokensPerDiffLine)).filter(Number.isFinite));
  const passPct = list.length ? (done.length / list.length) * 100 : 0;
  return {
    group: groupName,
    runs: list.length,
    done: done.length,
    pass: `${passPct.toFixed(0)}%`,
    avgSteps: steps.toFixed(1),
    avgSec: Math.round(durS),
    cacheHit: `${cache.toFixed(1)}%`,
    reasoning: `${reason.toFixed(1)}%`,
    tokPerLine: tokPerLine ? Math.round(tokPerLine) : '-'
  };
}

function printSection(title, keyFn) {
  const map = new Map();
  for (const r of rows) {
    const key = keyFn(r);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(r);
  }
  console.log(`\n=== ${title} ===`);
  console.table([...map.entries()].map(([k, list]) => summarize(k, list)));
}

console.log(`Analyzed ${rows.length} runs from ${filePath}`);
printSection('By Model', (r) => r.model || 'unknown');
printSection('By Step-Down Reason', (r) => r.steppedDownReason || (r.steppedDownFrom ? 'low-quota' : 'none'));
printSection('By Feature Set', (r) => (Array.isArray(r.features) && r.features.length ? r.features.join(',') : 'baseline (untagged)'));
