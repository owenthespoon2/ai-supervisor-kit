You are working in the repo at {{REPO}}. Do exactly ONE task, then stop.

Rules live in files, read them first (do not ask me to repeat them):
- AGENTS.md
- .claude/skills/*/SKILL.md (hub-invariants always; hub-tests, hub-visual-check, board-edit when they apply)

Hard invariants: never touch data/ or PROJECT.md, no force-push, work only on the staging branch for overnight runs, do not commit unrelated files.

Your task (one line from BOARD.md):
{{TASK}}

Token rule: read only the exact task line and named files/line ranges, reuse the stable rule prefix, change the scope only when the acceptance check requires it, and end with the exact diff/check result.

Do not mark the BOARD task done, commit, switch branches, or push. The runner records completion only after checks pass and any enabled delivery succeeds.
Work alone in THIS session until the task is complete: never use the task/subagent tool or background agents (in non-interactive mode the run ends as soon as your turn ends, which loses their work). Do every step yourself, run the task's required checks, and end with the exact diff/check result plus a one-line lesson.
The runner commits locally on the existing staging checkout, then delivers only this task's change as a fast-forward-safe commit to origin/main after checks pass. It must not include unrelated pending staging reviews or push any staging branch.
Use the available tools and repository files needed to complete the task without asking for routine permission. Follow the project instructions for protected data, private source folders, receipts, secrets and files explicitly marked read-only; broad tool access does not override those safeguards. The agent runner lives in C:\Projects\ai-supervisor-kit\hub-agent (its own git repo); edit it when the task requires it, and do not stop merely because an in-scope file is outside the project checkout.
