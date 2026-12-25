# Post-Completion Next-Task Recheck (2-Minute Window)

**Status:** planned
**Date:** 2026-12-25

## Goal

After completing a task (`submit_result`), automatically recheck for the next queued task within 2 minutes so consecutive multi-round workflows do not stall on the ~15-minute repeated Gmail trigger interval.

## Background

- Single Gmail wake notifications currently arrive and trigger in ~2 minutes.
- For repeated consecutive tasks, Google's Gmail trigger checks roughly every ~15 minutes, removing the real-time hook advantage of Gmail wake.
- Checking for a follow-up task within a 2-minute window after `submit_result` allows back-to-back tasks (such as review → fix → re-review loops) to continue without waiting for the next 15-minute Gmail cycle.

## Planned Scope

1. **Post-completion recheck instruction / hint:**
   - Extend `submit_result` response metadata (e.g., `next_step` / recheck hint) and agent instructions so that if `get_assignment` immediately after `submit_result` returns `null`, the agent rechecks for newly queued work within 2 minutes.
2. **Documentation & Skills:**
   - Update `README.md`, `README.en.md`, and `skills/batch-edit-verify/SKILL.md` with the 2-minute post-completion recheck guidance.
3. **Verification:**
   - Confirm `submit_result` response contract remains backward-compatible and `npm test` passes.
