---
name: batch-edit-verify
description: >-
  Use for gemini-workspace edit tasks to apply multi-hunk or multi-file changes
  atomically, run checks in parallel, and report concise results.
---

# Batch Edit & Verify

## When to use

- When implementing features, bug fixes, or refactors in an `edit` task.
- When running registered workspace checks (`build`, `lint`, `test`) before submitting.

## Procedure

1. **Edit atomically in one call:**
   - For multiple changes in one file, use `edit_file` with `edits: [{ old, new }, ...]`.
   - For changes across multiple files, use `edit_file` with `files: [{ path, edits: [...] }]` so all matches are validated before writing.
2. **Run checks in parallel:**
   - If multiple checks are registered, run them together with `run_check(names: [...])` instead of calling `run_check` one by one.
3. **Report and check queue:**
   - Send short milestone updates via `post_message` only when useful or blocked.
   - Submit a concise summary (goal, changed files, verification output, remaining risks) via `submit_result`.
   - Call `get_assignment(wait_secs=60)` right after `submit_result` to long-poll and immediately claim the next queued task without waiting for the ~15-minute repeated Gmail trigger interval.
   - If `get_assignment(wait_secs=60)` returns `null`, call it once more (`recheck_within_secs: 120` in `submit_result`) before ending the session.
