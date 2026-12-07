// DeepSeek V4-Pro USD per 1M tokens (peak). Off-peak = half price.
export const PRICES = { deepseek: { hit: 0.044, miss: 1.32, out: 3.96 } };

export function costUsd({ provider = 'deepseek', input = 0, output = 0, cacheRead = 0, offPeak = false }) {
  if (provider === 'copilot') return 0;
  const p = PRICES.deepseek;
  const miss = Math.max(0, input - cacheRead);
  const usd = (cacheRead * p.hit + miss * p.miss + output * p.out) / 1e6;
  return offPeak ? usd / 2 : usd;
}

export function costYen(u, yenPerUsd = 150) {
  return costUsd(u) * yenPerUsd;
}

// Copilot: no yen, count requests instead.
export function requestCount(provider, prev = 0) {
  return provider === 'copilot' ? prev + 1 : prev;
}
