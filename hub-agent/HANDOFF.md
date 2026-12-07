# hub-agent handoff

Status (8 Dec 2026): steps 1-6 done, nothing committed in either repo.

Done: config.example.json; pricing/schedule/caps/pick-task/breaker modules; runner.mjs (--dry-run, --config, --stop, usage parse, state.json, runs.jsonl); prompts/task.md; 6 node:test tests pass; dry-run against spoon-archive OK; spoon-archive docs/agent-tab-plan.md rewritten.
Not done / verify next:
- Real `opencode run --format json` event shape was NOT verified (no model call allowed). parseUsage assumes step-finish events with part.tokens {input,output,cache:{read,write}}; check on the first real run and fix.
- Per-task cap only checked between sessions (one session = one step); no finer steps yet. Task success = its line vanished from BOARD.md's open list (board-edit ticks it).
- No Telegram/Hub pause prompt (AGENT-TAB-3). Copilot model id unverified (`opencode models`).
- Not committed.

## Verified 8 Dec
- `opencode run --format json` event shape checked on a local model: `{"type":"step_finish","part":{"type":"step-finish","tokens":{"input","output","reasoning","cache":{"read","write"}}}}`. parseUsage counts reasoning as output (DeepSeek bills it so).
- Copilot model id still unverified: run `opencode models github-copilot` after `/connect`.
