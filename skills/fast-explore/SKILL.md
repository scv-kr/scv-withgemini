---
name: fast-explore
description: >-
  Use when claiming a gemini-workspace task or exploring, searching, and reading
  code in a repository with minimal round-trips and token usage.
---

# Fast Explore

## When to use

- Right after calling `get_assignment` to understand a repository.
- Whenever you need to locate files, search symbols, or inspect multiple code sections.

## Procedure

1. **Use `workspace_context` first:** Read `workspace_context` (`entries`, `branch`, `git_status`) returned by `get_assignment` instead of calling `list_dir` or `git status` again.
2. **Batch independent reads:** Combine multiple `list`, `glob`, `search`, `read`, `outline`, and `git` queries into a single `batch_inspect` call (up to 20 ops in parallel).
3. **Narrow before reading:**
   - For broad text/regex searches, call `search_files` with `files_only: true` first to get matching file paths and counts without line bodies.
   - For large files, call `outline_files` first to get symbol/function line numbers, then fetch only the needed slices with `read_files(ranges: [{ path, start_line, end_line }])`.
4. **Avoid full-file dumps:** Only read whole files when they are small or full context is required.
