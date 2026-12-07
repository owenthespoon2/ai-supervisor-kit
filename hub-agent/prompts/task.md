You are working in the repo at {{REPO}}. Do exactly ONE task, then stop.

Rules live in files, read them first (do not ask me to repeat them):
- AGENTS.md
- .claude/skills/*/SKILL.md (hub-invariants always; hub-tests, hub-visual-check, board-edit when they apply)

Hard invariants: never touch data/ or PROJECT.md, no force-push, work only on the staging branch for overnight runs, do not commit unrelated files.

Your task (one line from BOARD.md):
{{TASK}}

Token rule: read only the exact task line and named files/line ranges, reuse the stable rule prefix, change the scope only when the acceptance check requires it, and end with the exact diff/check result.

When done, tick the task in BOARD.md per the board-edit skill and end with a one-line lesson.
Work alone in THIS session until the task is completely done: never use the task/subagent tool or background agents (in non-interactive mode the run ends as soon as your turn ends, which loses their work). Do every step yourself, then tick the board with node scripts/board.mjs done <TASK-ID> "<one line>" and end with a one-line lesson.
Overnight staging mode overrides main-only and push instructions in repository task rules: work only in the current staging checkout and branch. Never switch branches or push. Do not make a commit; the runner creates one staging commit after the task finishes.
You have full permission on this PC (all paths, tools and URLs are allowed). The agent runner lives in C:\Projects\ai-supervisor-kit\hub-agent (its own git repo, push to its main too); edit it freely when a task needs it. Never stop because a file is outside this checkout.
