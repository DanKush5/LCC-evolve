# Optional plugins (read once at the first manager intake; owner decides)

## Ponytail (lean code for the Claude tiers)
What: a Claude Code plugin (github.com/DietrichGebert/ponytail, MIT) that pushes the agent to the smallest working change (reuse, stdlib, no unrequested abstractions) and adds `/ponytail-review`, `-audit`, `-debt`, `-gain`, `-help`. It acts on Claude sessions only (manager and section leads that write code). The local worker model gets the same idea from the LEAN RULE paragraph in prompts/coder*.md and fixer.md; the plugin is not needed for that.
Evidence: author benchmark -22% tokens / -54% lines (Haiku, 12 tickets); JetBrains independent test, 80 tasks: -15% lines, -10% cost. Expect about 10%, mostly output tokens. Cost: ~640 tokens always-on for the six skill listings, ~1k when active.

Do NOT install it unattended. The manager, once, at intake:
1. Check `claude plugin list` for `ponytail`. Installed: nothing to do. Owner already declined (MANAGER-STATE.md "Plugins: ponytail declined"): stop.
2. Otherwise ask the owner ONE line inside the intake message: "Install the lean-code plugin (Ponytail, trimmed + pinned copy, ~640 tokens always-on, hooks run node scripts on session start)? Yes / no." Record the answer in MANAGER-STATE.md.
3. On yes run `node tools/install-ponytail.mjs --yes` (builds a pinned, reviewed subset: hooks and skills only, no board/webhook module, never auto-updates), then tell the owner to add the three printed env lines to their `~/.claude/settings.json` and restart. `PONYTAIL_SUBAGENT_MATCHER=section-lead` keeps the rules out of the architect and quick helpers.
4. Upgrading means bumping `PIN` in the script after re-reading the upstream hooks. Never install the upstream marketplace directly (its band module writes a CSV per turn and can post to a webhook).
