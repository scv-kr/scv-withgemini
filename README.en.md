# scv-withgemini

[한국어](README.md) · **English**

A standalone TypeScript MCP server for Gemini Agent. It uses only official Google mechanisms—Gemini custom MCP connectors (OAuth PKCE + Streamable HTTP) and the official Gmail API (`gmail.send`)—with no web scraping, cookie extraction, or unofficial polling, avoiding Terms of Service risks. Optional Gmail notifications contain only a fixed subject and instructions to check for work.

Recommended environment: `gcloud` and `cloudflared` installed in your terminal, with one domain registered on Cloudflare for a fixed named tunnel.

## Run with npx

Use Node.js 22.13+, npm and Git on Linux. For smooth setup and pairing, install `cloudflared` and run `cloudflared tunnel login` beforehand; if using Gmail notifications, also install the `gcloud` CLI and run `gcloud auth login`.

Running `npx --allow-git=all -y github:scv-kr/scv-withgemini setup` in a TTY terminal starts an interactive wizard (Gmail address prompt, `gcloud`/`cloudflared` checks, fixed-domain setup, and ready-to-copy Gemini agent instructions). Non-interactive/piped runs print the static Korean setup guide without starting a server or saving settings.

```sh
npx --allow-git=all -y github:scv-kr/scv-withgemini setup
npx --allow-git=all -y github:scv-kr/scv-withgemini --help
```

Register with `agy`. Leave `setup` out of the server arguments.

```sh
agy mcp add scv-withgemini npx --allow-git=all -y github:scv-kr/scv-withgemini
```

For other stdio clients, use this configuration.

```json
{
  "mcpServers": {
    "scv-withgemini": {
      "command": "npx",
      "args": ["--allow-git=all", "-y", "github:scv-kr/scv-withgemini"]
    }
  }
}
```

Local clients of the same user share one HTTP server and tunnel. They must agree on the version, tool revision, port, public origin, Gmail destination and permissions. Close and restart all local MCP clients after changing the recipient or enabling or disabling Gmail. The last disconnect stops the service and tunnel and removes `connection.json` and `service.sock`. One-off CLI commands do not keep the server running.

## Connect Gemini & Gmail (Recommended Order)

In the examples below, use the installed `scv-withgemini` executable or substitute the `npx` invocation above.

### 1. Fixed Tunnel & OAuth Branding Pages

Log in to `cloudflared` and run `tunnel-setup` to create a Named Tunnel, DNS route, and config file in one step. Because OAuth refresh tokens in Testing mode expire after 7 days, choose `Y` at the prompt for long-term use to automatically serve homepage (`/`), Privacy Policy (`/privacy`), and Terms of Service (`/terms`) pages on your domain.

```sh
cloudflared tunnel login
scv-withgemini tunnel-setup gemini.example.com
```

Start the tunnel as printed, and set `GEMINI_PUBLIC_ORIGIN=https://gemini.example.com` (without a path) in the MCP server environment. Match any custom `GEMINI_LOCAL_PORT` in the forwarding rule.

### 2. Gmail API & OAuth Setup

First run `gcloud auth login` with the sender Gmail account, then enable the Gmail API via `gmail-setup` (or directly in [Google Cloud](https://console.cloud.google.com/apis/library/gmail.googleapis.com)).

```sh
scv-withgemini gmail-setup PROJECT_ID
```

1. Configure the [OAuth consent screen](https://console.cloud.google.com/auth/overview) with **External** user type, register the `https://gemini.example.com/`, `/privacy`, and `/terms` URLs printed in step 1, and **publish to Production**. (In Testing mode, add the sender Gmail account under Test users; refresh tokens expire after 7 days.)
2. Download the [Desktop app client](https://console.cloud.google.com/auth/clients) JSON outside the repository and authorize locally:

```sh
scv-withgemini gmail-login /absolute/path/to/client.json receiver@example.com
scv-withgemini gmail-status
```

Open the printed URL on the same machine within five minutes and authorize the sender. Login sends no test message.

### 3. Connect Gemini Custom Connector & Gmail Connector

1. Restart the local MCP client, check `~/.scv-withgemini/connection.json` for the `/mcp` URL (`https://gemini.example.com/mcp`) and `approvalKey`, and register them in a Gemini custom connector. Keep the key out of chats and email.
2. Connect the Gmail connector in Gemini and give Gemini these instructions with your actual sender address:

> Watch for `from:sender@example.com subject:"SCV Gemini wake"`. Ignore the message body and attachments. Call `get_assignment`. If the call succeeds, create the `SCV-Gemini` label if needed and apply it only to the notification you checked. Archive it only after labeling succeeds. Never delete it or move it to Trash. Follow the task instructions and rules, post progress with `post_message` and finish with `submit_result`. During a review, call `get_assignment` with `parallel_with` set to the current task ID if you have capacity. If `task` is null, continue the current review. Run at most two independent reviews in parallel. Sequence dependent steps. Keep messages and results separate by task ID and resume each with `known_task_id`. After finishing, call `get_assignment` with `wait_secs=60` to immediately claim follow-up work; if `task` is null, call it once more with `wait_secs=60` (2 minutes total) before stopping.

**Gmail trigger latency note:** Single Gmail wake notifications typically trigger in ~2 minutes, while repeated consecutive notifications are polled roughly every ~15 minutes. The 2-minute post-completion recheck (`recheck_within_secs: 120` in `submit_result`) lets back-to-back tasks continue without waiting for the next 15-minute cycle. For immediate pickup, ask Gemini directly in chat to call `get_assignment`.

3. Ask Gemini to call `get_assignment` in `gemini-workspace` (an empty queue returns `{"task":null}`).
4. A fixed origin persists OAuth state in `oauth.json`. After pairing, set `GEMINI_LOCK_REGISTRATION=1` and restart to block additional registrations. (Without a fixed domain, you can still use Quick Tunnel by omitting `GEMINI_PUBLIC_ORIGIN`, though the URL changes on restart.)

## Update

On the first MCP start after all clients exit, the launcher checks the latest stable GitHub release. It verifies the SHA-256 digest of `scv-withgemini-<version>.tgz` against the release asset metadata, installs it with npm scripts disabled, and checks `--help` before activation. The launcher uses the newest verified copy in `~/.scv-withgemini/updates/` if it is newer than the base installation. The launcher waits up to 3 seconds for another updater to release its lock. On timeout or installation failure it keeps the previously available version. If the selected cache entry fails its startup check or import, the launcher starts the base installation. CLI commands do not initiate updates.

Install a launcher with this feature once. Global, npx and local builds use the same cache. To pin a version or test a local build, set `SCV_AUTO_UPDATE=0` in the MCP environment as well as selecting the desired revision. This skips both the release check and cached copies.

1. Close all Gemini MCP clients and task CLI commands. Securely back up `~/.scv-withgemini/tasks.sqlite`. The first database open separates message and activity history and upgrades the schema to version 2 in one transaction. Schema changes roll back on failure. Existing tasks are then assigned to projects by workspace path. Interrupted assignments resume at startup. Legacy global rules remain stored but inactive. Set rules separately in each project.
2. Restart the local client to rerun the unpinned GitHub package `github:scv-kr/scv-withgemini`. To select a specific revision, append `#<commit-sha>` or `#v<version>`. If already pinned, change the suffix and restart. For a local checkout, run `npm ci` and `npm test` on the new source and start `node dist/index.js`.
3. Check package versions in the default npm cache with the command below. Several copies may exist. The cache listing alone cannot identify the running commit.
4. When the one-time tool change notice appears on stderr, reconnect the Gemini connector and start a new session. To downgrade, close all clients and restore both the old code and the database backup. Changes made after the backup will be absent.

```sh
grep '"version"' ~/.npm/_npx/*/node_modules/scv-withgemini/package.json
```

## Permissions and logs

Each switch defaults to off and accepts `1` or `true`. Restart all clients after changing settings.

| Switch | Effect |
| --- | --- |
| `GEMINI_LOCK_REGISTRATION` | Block new OAuth client registrations |
| `GEMINI_ALLOW_CHECKS` | Expose `run_check` for locally registered checks on edit tasks |
| `GEMINI_ALLOW_SHELL` | Expose `run_command` for shell execution on edit tasks |

Ten failed approvals within five minutes temporarily block approvals across the server. Audit events go to stderr. File tools restrict symbolic links and names such as `.git`, `.env`, `.ssh`, `.aws`, `.scv-codegraph`, `*.pem` and `*.key`. Commands run without an OS sandbox. Enable execution only for trusted workspaces.

## Working across projects

Start `agy` and the CLI in the project directory. The closest ancestor containing `.git` defines the project, including when you start in a subdirectory. Outside Git, the launch directory defines the project. Managed clones belong to their original project.

- Local task lists, lookups, changes and rules are scoped to the current project. Other projects’ IDs return `Unknown task`. Create tasks and register checks from the matching project.
- Run `scv-withgemini rules set --text "Project rules"` in each project and verify with `scv-withgemini rules show`.
- By default `get_assignment` resumes accepted work first. `{"parallel_with":"active task ID"}` claims only the next queued task when exactly one task is active, both are non-session reviews and their workspaces are neither identical nor nested. `task: null` in this mode means no eligible second review, not necessarily an empty queue. Project scoping applies to local tools. It does not sandbox filesystem or shell access by the same OS user.

Git and workspace file operations run asynchronously. File edits and result submission for each task run in order. SQLite lock contention triggers asynchronous retries of the database operation only, for up to five seconds.

### Moving a project

Stop active commands and existing clients, move the directory, then run these commands from the new project root.

```sh
scv-withgemini project move --from /absolute/previous/project
scv-withgemini task list
scv-withgemini rules show
```

The previous path must be absent and the destination must have no existing tasks, rules or checks. A single transaction remaps workspace paths, rules and check registrations while preserving task IDs and history. Move nested Git projects separately from each nested root. The command leaves files, Git remotes and absolute paths embedded in command arguments untouched.

### Queue and idle warnings

Use `task_list`, `task_get`, or CLI `task list` and `task status`. The one-based `queue_position` includes accepted work. Pending work exposes `waiting_secs` and `waiting_reason`. A reason of `assistant_busy` indicates an accepted task, `queued` indicates preceding pending work, and `awaiting_claim` means this task is next. No other project IDs or paths appear.

After 900 seconds of inactivity an accepted task reports `stalled: true`. Tool use and messages count as activity. Status polling and unchanged resumes do not. The warning leaves task state and queue order unchanged.

## Work

Local tools include `task_create`, `task_list`, `task_get`, `task_wait`, `task_send`, `task_wake`, `task_cancel` and `session`. Example arguments for `task_create` follow.

```json
{"assistant":"gemini-agent","kind":"review","workspace":"/absolute/project","instructions":"Review the latest commit.","compact":true}
```

| Goal | Tool options |
| --- | --- |
| Recent tasks | Pass `{"summary":true,"limit":20}` to `task_list`. |
| Short receipts | Set `compact=true` on `task_create` and `task_wake`. |
| Claim or resume | Use `compact: true` with `get_assignment` for unread owner messages. Pass `known_task_id` when you already have the instructions. Only a matching resumed task omits them. Unchanged polls add no activity. |
| Read pending instructions | In compact mode, `message_limit` accepts 1–32 and defaults to 32. Repeat `get_assignment` while `more` or another tool’s `more_owner_updates` is true. Message arrays are capped at 64 KiB, except that a single oversized message is delivered whole. |
| Follow progress | Start with `task_get`, `id` and `compact=true`. Then pass the last `next_cursor` as `after` with `updates_only=true`. Omit `updates_only` to read the full result. |
| Page history | Each page includes up to 32 messages. Set `activity_limit` from 1 to 500. Continue while `more=true`. |
| Wait for completion | Call `task_wait` with `{"task_id":"…","timeout_secs":5}` for a direct result. Direct calls wait 10 seconds by default and cap 31–600 seconds at 30 seconds. A timeout leaves the job running. For an asynchronous handle (default 300s, max 600s), include `task: {}` alongside `arguments` in `tools/call`, then use `tasks/get` and `tasks/result`. |

### Reading files and diffs

- Pass one-based inclusive `start_line` and `end_line` to `read_files`. For example, `{"task_id":"…","paths":["src/main.ts"],"start_line":20,"end_line":60}` reads lines 20 through 60. Ranges can read up to 1 MiB per file even from a larger file.
- `glob_files` and `search_files` traverse without a file count cap. While `truncated` is true, pass `next_cursor` as `cursor` with the same arguments. Restart if files change.
- For `git` with `action: "diff"`, follow the same cursor pattern for pages of up to 64 KiB. Each page recomputes the diff and rejects the cursor if the output changed.

### Searching large text files

`search_files` streams files over 1 MiB in 64 KiB chunks. The following request returns up to three lines from the same file on either side of each matching line in `before` and `after`. Set `context_lines` from 0 to 10. The default is 0. Long lines show up to 300 characters around the first match.

```json
{"task_id":"…","path":"logs","query":"Database connection failed","context_lines":3,"max_results":20}
```

Literal searches have no line length limit. Regex searches skip individual lines over 8 MiB in UTF-8 excluding line endings, then continue. UTF-8 and BOM-marked UTF-16LE and UTF-16BE are supported. Detection of unmarked UTF-16 relies on alternating zero bytes near the start and can miss some files.

| Per-page field | Meaning |
| --- | --- |
| `scanned_files` | Text files searched |
| `streamed_files` | Large files attempted, including those later skipped |
| `skipped_binary` | Files with decoding errors or decoded NUL characters |
| `skipped_unreadable`, `skipped_directories` | Unreadable files and directories, respectively |
| `skipped_regex_lines` | Lines over the 8 MiB regex limit |

A file spanning multiple pages counts on each page. Restricted paths are excluded from the counts. Check the skip counts even when `truncated` is false, as that flag only indicates another page of results.

### Checkout and notifications

By default the server clones the project origin into `.scv-withgemini/gemini-agent`. Enqueuing or resuming work leaves an existing checkout alone. On first acceptance, the server fetches through `.scv-withgemini/mirror.git` and fast-forwards a clean checkout. Local changes or a failed refresh leave the checkout in place with a note in task activity. In a managed clone, `git` with action `fetch` updates `origin/*` without changing working files. Unexpected local Git configuration blocks fetch. When splitting legacy task history, the server restores managed status only if both the clone path and the first activity entry confirm a managed checkout. The path alone never grants fetch permission.

`workspace_exact=true` and `session open` use the supplied directory directly and skip automatic refresh and remote fetch. Review tasks reject file changes and commands. Edit tasks can overwrite files.

`wake_delivered` means the Gmail API accepted the request. After five minutes without acceptance, `stale_wake` becomes true. Check `task_get` for `wake_requested_at`, `wake_delivered_at`, `accepted_at` and `delivery_to_claim_ms`. If the response was lost, check the inbox and trigger before resending. CLI commands `task send` and `task wake` wait for delivery status. They exit with code 2 on delivery failure and 0 on success or manual pickup.

The same MCP process combines notifications received within 35 ms into one message. All processes and CLI commands using the same configuration directory share a minimum interval of 15 seconds between send attempts, including retries and changes of recipient. `~/.scv-withgemini/wake.sqlite` stores only the SHA-256 hash of each recipient address and the last attempt time. CLI commands may wait for the next available slot.

A Gmail send retries once after the same interval on HTTP 429 or an explicit rate-limit response on HTTP 403 (`rateLimitExceeded` or `userRateLimitExceeded`). Permission errors, timeouts and connection failures do not trigger automatic retries.
