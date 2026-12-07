// Consecutive failures -> halt.
export function makeBreaker(max = 3) {
  let fails = 0;
  return {
    record(ok) { fails = ok ? 0 : fails + 1; return this.halted(); },
    halted() { return fails >= max; },
    get fails() { return fails; },
  };
}
