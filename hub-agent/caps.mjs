// Decide between steps only. Never stops mid-step.
// spent: {task, day, total} yen so far. estNext: estimated yen of the next step.
export function decide({ spent, caps, estNext = 0, offPeakOnly = false, peak = false }) {
  if (offPeakOnly && peak) return { action: 'pause', reason: 'peak hours (offPeakOnly)' };
  for (const [k, label] of [['perTask', 'task'], ['perDay', 'day'], ['total', 'total']]) {
    const cap = caps?.[k];
    if (cap == null) continue;
    const cur = spent?.[label] ?? 0;
    if (cur + estNext > cap) {
      return { action: 'pause', reason: `${k} cap ${cap} yen would be crossed (${Math.round(cur)} + ~${Math.round(estNext)}); raise cap or stop`, cap: k };
    }
  }
  return { action: 'continue' };
}
