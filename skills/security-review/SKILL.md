---
name: security-review
description: >-
  Use for gemini-workspace review tasks to audit security, concurrency, error
  handling, and test coverage without modifying files.
---

# Security & Quality Review

## When to use

- When assigned a `review` task or asked to inspect code quality, security, or architecture.

## Procedure

1. **Stay strictly read-only:** Never call `write_file`, `edit_file`, `run_check`, or `run_command` during a review task.
2. **Gather evidence efficiently:** Use `batch_inspect`, `outline_files`, and `read_files(ranges)` to inspect entry points, auth/permission boundaries, external I/O, and tests.
3. **Audit key areas:**
   - **Security:** OAuth/token handling, path traversal or symlink restrictions, secret leakage, command/shell exposure.
   - **Reliability & Concurrency:** Race conditions, lock/retry handling, signal cancellation, resource cleanup.
   - **Tests & Contracts:** Missing edge-case tests, backward compatibility breaks, doc/code drift.
4. **Report by priority:** Submit findings via `submit_result` ordered by severity (High / Medium / Low), citing exact `file:line` and symbol names for every claim. Separate verified facts from hypotheses.
