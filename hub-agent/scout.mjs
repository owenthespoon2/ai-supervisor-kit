import fs from 'node:fs';
import path from 'node:path';

const IGNORE_DIRS = new Set(['node_modules', '.git', '.svelte-kit', 'build', 'dist', 'data', 'archive', '.claude', 'coverage']);

function walkRepoFiles(repoDir, maxDepth = 7) {
  const out = [];
  const visit = (dir, relBase, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (IGNORE_DIRS.has(entry.name)) continue;
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(path.join(dir, entry.name), rel, depth + 1);
      else if (/\.(?:ts|svelte|mjs|js|md)$/i.test(entry.name)) out.push(rel);
    }
  };
  visit(repoDir, '', 0);
  return out;
}

export function extractTaskKeywords(taskLine) {
  const clean = String(taskLine || '').replace(/\*\*/g, ' ');
  const paths = [...clean.matchAll(/(?:apps|src|lib|routes|scripts|docs)\/[A-Za-z0-9_.\-\[\]\/]+/g)].map((m) => m[0].toLowerCase());
  const routeHits = [...clean.matchAll(/\/[a-z0-9-]+(?:\/[a-z0-9_\[\]-]+)+/gi)].map((m) => m[0].toLowerCase());
  const stop = new Set(['model', 'haiku', 'sonnet', 'opus', 'effort', 'low', 'medium', 'high', 'after', 'done', 'check', 'vitest', 'spec', 'built', 'valid', 'only', 'from', 'with', 'that', 'this', 'saved', 'into', 'optional', 'when']);
  const words = [...clean.toLowerCase().matchAll(/[a-z][a-z0-9-]{2,}/g)]
    .map((m) => m[0])
    .filter((w) => !stop.has(w));
  const splitParts = words.flatMap((w) => w.split('-').filter((p) => p.length >= 3));
  return {
    explicitPaths: [...new Set([...paths, ...routeHits])],
    keywords: [...new Set([...words, ...splitParts])].slice(0, 18)
  };
}

function extractFileSummary(repoDir, relPath) {
  const full = path.join(repoDir, relPath);
  let lines;
  try { lines = fs.readFileSync(full, 'utf8').split(/\r?\n/); } catch { return null; }
  const exports = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*export\s+(?:async\s+)?(?:function|const|class|type|interface)\s+[A-Za-z0-9_]+/.test(line)) {
      exports.push(`L${i + 1}: ${line.trim().slice(0, 110)}`);
      if (exports.length >= 10) break;
    } else if (relPath.endsWith('.svelte') && /^\s*(?:<script\b|<style\b)/.test(line)) {
      exports.push(`L${i + 1}: ${line.trim().slice(0, 60)}`);
      if (exports.length >= 10) break;
    }
  }
  return { path: relPath, lines: lines.length, exports };
}

export function harvestTaskContext(repoDir, taskLine, maxFiles = 10) {
  const all = walkRepoFiles(repoDir);
  const { explicitPaths, keywords } = extractTaskKeywords(taskLine);
  const isDesignSlice = /DESIGN-SLICE|\.svelte/i.test(String(taskLine || ''));
  const scored = [];
  for (const rel of all) {
    const low = rel.toLowerCase();
    let score = 0;
    for (const p of explicitPaths) {
      if (low.includes(p)) score += 25;
    }
    for (const kw of keywords) {
      if (low.includes(kw)) score += 6;
    }
    if (score > 0) {
      if (isDesignSlice && low.endsWith('.svelte') && (low.startsWith('apps/hub/src/routes/') || low.startsWith('apps/hub/src/lib/components/'))) score += 5;
      if (low.startsWith('apps/hub/src/lib/server/')) score += 6;
      else if (low.startsWith('apps/hub/src/lib/') && !low.includes('/components/')) score += 5;
      else if (low.startsWith('apps/hub/src/routes/') && low.endsWith('+page.server.ts')) score += 4;
      if (low.endsWith('.test.ts') || low.endsWith('.test.mjs')) score -= 3;
      if (low.startsWith('docs/')) score += 1;
      scored.push({ rel, score });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
  const picked = scored.slice(0, maxFiles).map((item) => extractFileSummary(repoDir, item.rel)).filter(Boolean);
  return { keywords, files: picked };
}

export function formatHarvestMap(harvest) {
  if (!harvest.files.length) return '';
  const lines = ['Pre-scouted repo map (read these first instead of broad searches):'];
  for (const f of harvest.files) {
    lines.push(`- ${f.path} (${f.lines} lines)${f.exports.length ? ': ' + f.exports.slice(0, 5).join(' | ') : ''}`);
  }
  return lines.join('\n');
}

export async function runLocalScout({
  repoDir,
  taskLine,
  localUrl = 'http://127.0.0.1:1234/v1',
  model = 'qwen/qwen3.5-9b',
  thinking = false,
  request = fetch,
  timeoutMs = 35_000
}) {
  const harvest = harvestTaskContext(repoDir, taskLine);
  const mapText = formatHarvestMap(harvest);
  if (!mapText) return { brief: '', usedLocalAi: false, model: null, files: 0 };

  try {
    const body = {
      model,
      temperature: 0.1,
      max_tokens: 1400,
      ...(thinking ? { chat_template_kwargs: { enable_thinking: true } } : { reasoning_effort: 'none', chat_template_kwargs: { enable_thinking: false } }),
      messages: [
        {
          role: 'system',
          content: 'You are a concise codebase scout preparing a coding agent for one task. Using ONLY the provided task and harvested file/export map, write a tight bullet checklist (max 10 lines): (1) exact files & line numbers to read/edit/create, (2) exact existing helper/type names to reuse, (3) exact test file & check commands, (4) what not to touch. Never invent file paths or symbols not in the map.'
        },
        {
          role: 'user',
          content: `Task:\n${taskLine}\n\n${mapText}`
        }
      ]
    };
    const res = await request(`${localUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return { brief: mapText, usedLocalAi: false, model: null, files: harvest.files.length };
    const data = await res.json();
    const msg = data?.choices?.[0]?.message;
    const text = String(msg?.content || '').trim();
    if (!text) return { brief: mapText, usedLocalAi: false, model: null, files: harvest.files.length };
    return {
      brief: `${mapText}\n\nLocal AI scout (${model}, thinking ${thinking ? 'on' : 'off'}):\n${text.slice(0, 2000)}`,
      usedLocalAi: true,
      model,
      files: harvest.files.length
    };
  } catch {
    return { brief: mapText, usedLocalAi: false, model: null, files: harvest.files.length };
  }
}
