// USD per 1M tokens (peak rates; off-peak = half price where supported).
// DeepSeek rates verified Dec 2026:
//   deepseek-flash (V4.1-Flash-1017): off-peak 0.003 / 0.15 / 0.60 -> peak 0.006 / 0.30 / 1.20
//   deepseek-v4-pro (V4-Pro-0813):    off-peak 0.022 / 0.66 / 1.98 -> peak 0.044 / 1.32 / 3.96
export const MODEL_PRICES = {
  'deepseek-flash': { hit: 0.006, miss: 0.30, cacheWrite: 0, out: 1.20, peakDiscount: 0.5 },
  'deepseek-v4-pro': { hit: 0.044, miss: 1.32, cacheWrite: 0, out: 3.96, peakDiscount: 0.5 },
  'gemini-free': { hit: 0, miss: 0, cacheWrite: 0, out: 0, peakDiscount: 1 },
  free: { hit: 0, miss: 0, cacheWrite: 0, out: 0, peakDiscount: 1 }
};

export const PRICES = {
  deepseek: MODEL_PRICES['deepseek-v4-pro'],
  'deepseek-flash': MODEL_PRICES['deepseek-flash'],
  'deepseek-v4-pro': MODEL_PRICES['deepseek-v4-pro']
};

export function resolveModelPrices(provider = 'deepseek', model = '', customPrice = null) {
  if (customPrice && typeof customPrice === 'object') {
    return {
      hit: Number(customPrice.hit) || 0,
      miss: Number(customPrice.miss) || 0,
      cacheWrite: Number(customPrice.cacheWrite) || 0,
      out: Number(customPrice.out) || 0,
      peakDiscount: Number.isFinite(Number(customPrice.peakDiscount)) ? Number(customPrice.peakDiscount) : 1
    };
  }
  const p = String(provider || '').toLowerCase();
  const m = String(model || '').toLowerCase();
  if (p === 'copilot' || p === 'copilot-cli' || p === 'agy' || p === 'local' || p === 'lmstudio' || p === 'none') {
    return MODEL_PRICES.free;
  }
  if (p === 'gemini-free' || m.includes('free')) return MODEL_PRICES.free;
  if (m.includes('flash') && (p === 'deepseek' || m.includes('deepseek'))) {
    return MODEL_PRICES['deepseek-flash'];
  }
  if (p === 'deepseek' || m.includes('deepseek')) {
    return MODEL_PRICES['deepseek-v4-pro'];
  }
  return MODEL_PRICES.free;
}

export function costUsd({
  provider = 'deepseek',
  model = '',
  input = 0,
  inputMiss,
  output = 0,
  visibleOutput = 0,
  reasoning = 0,
  cacheRead = 0,
  cacheWrite = 0,
  offPeak = false,
  price = null
}) {
  if (provider === 'copilot' || provider === 'copilot-cli' || provider === 'agy' || provider === 'local' || provider === 'none') return 0;
  const p = resolveModelPrices(provider, model, price);
  const miss = inputMiss !== undefined ? Math.max(0, Number(inputMiss) || 0) : Math.max(0, (Number(input) || 0) - (Number(cacheRead) || 0));
  const billedOut = (Number(output) || 0) > 0
    ? Number(output) || 0
    : Math.max(0, (Number(visibleOutput) || 0) + (Number(reasoning) || 0));
  const usd = ((Number(cacheRead) || 0) * p.hit + miss * p.miss + (Number(cacheWrite) || 0) * p.cacheWrite + billedOut * p.out) / 1e6;
  return offPeak ? usd * (p.peakDiscount ?? 0.5) : usd;
}

export function costYen(u, yenPerUsd = 150) {
  return costUsd(u) * yenPerUsd;
}

// Copilot: no yen, count requests instead.
export function requestCount(provider, prev = 0) {
  return provider === 'copilot' || provider === 'copilot-cli' ? prev + 1 : prev;
}
