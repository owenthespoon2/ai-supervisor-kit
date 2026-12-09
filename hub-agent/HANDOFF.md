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

## Copilot route (8 Dec)
- OpenCode's GitHub Copilot route FAILS: Fusion is first-party only. Use provider `copilot-cli` (GitHub Copilot CLI 1.0.122, signed in): runs `copilot -p "<prompt>" --model <auto|gpt-6-luna|...> --output-format json --no-ask-user --allow-all-tools` in repoDir.
- Windows runner child processes use `windowsHide`; task delivery uses `git apply --cached --3way` so non-overlapping edits on `main` can be preserved. Real conflicts remain halted with the staged task commit intact.
- Default model `auto`; tasks whose id starts with `DESIGN-` use config `designModel` (default `gpt-6-luna`). The CLI has `view` and `powershell` tools so design tasks can screenshot and self-check.
- parseCopilotUsage reads the JSONL: last line is the `result` event (premiumRequests, codeChanges); assistant events carry `model`. runs.jsonl records `premiumRequests` and `model`; yen = 0. Tested with a fixture only, no real call yet.
- Delivery can merge a single changed docs index entry beside an adjacent main edit; overlapping entries and other real conflicts remain halted for review.

## Session terminal
On an interactive Windows `Console` or `RDP-Tcp` session, the runner opens one Windows Terminal window per started Copilot CLI or OpenCode task session and tails that session's output log in the state directory. The console is opened once outside Copilot's account-retry loop, so retries reuse the same window; polls and unrelated Hub requests do not start one. `--dry-run` and sessions without an interactive desktop remain windowless. The existing Copilot session ID/live-view endpoint and `runs.jsonl` result format are unchanged. Verify with `node --test hub-agent.test.mjs`, the Hub type check, and a GET of `/api/ai/agent-live`.
