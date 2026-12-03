@AGENTS.md

# Claude Code notes

Tool-neutral guidance goes in AGENTS.md; only Claude Code specifics here.

- **Entering the worktree:** after `node scripts/worktree.mjs new <slug>`, call `EnterWorktree` with `path`.
  Don't create worktrees with `EnterWorktree` and a `name`: that branches from `origin/main`, which can lag
  local `main` (the script branches from local `main` and installs deps). After shipping, `ExitWorktree` with `action: "keep"` returns the session to the main
  checkout (the worktree is already gone; `ExitWorktree` never removes one entered by `path`).
- **The gate:** the simplify pass is `/simplify`; the correctness review is `/code-review`, plus
  `/codex-review` for feature-scale work.
- **Subagents:** `Agent` with `isolation: "worktree"` auto-cleans only when the agent changed nothing;
  otherwise apply the AGENTS.md subagent rule.
