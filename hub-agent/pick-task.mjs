const SKIP = [/\(confirm\)/i, /\(later\b/i, /\[OWEN REVIEW/i, /\[NEEDS OWEN/i, /\[!\]/, /\[plan first\]/i, /STOP FOR REVIEW/i];
function prerequisitesDone(line, board) {
  const dependencies = [...line.matchAll(/\bafter\s+([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+)\b/g)].map((match) => match[1]);
  return dependencies.every((id) => {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`^\\s*- \\[x\\] \\*\\*${escaped}(?:\\s|\\*|:)`, 'm').test(board);
  });
}
export function pickTask(text, taskId = '') {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!/^\s*- \[ \] /.test(l)) continue;
    if (SKIP.some((r) => r.test(l))) continue;
    if (!prerequisitesDone(l, text)) continue;
    const m = l.match(/\*\*([A-Z0-9][A-Z0-9-]*)/);
    if (taskId && m?.[1] !== taskId) continue;
    return { id: m ? m[1] : null, line: l, lineNo: i + 1 };
  }
  return null;
}
