# Adding & Modifying CLI Commands

**Keywords:** command, factory pattern, Base44Command, CLIContext, Logger, runTask, spinner, theming, chalk, program.ts, register, banner, intro, outro

Commands live in `src/cli/commands/<domain>/`. They use a **factory pattern** — each file exports a function that returns a `Base44Command`.

## Actor command wiring

`src/cli/commands/actors/` registers deploy and delete through the same lifecycle as
functions. Keep name validation inside the action so failures use the global
JSON error envelope. Successful results use `RunCommandResult.stdout`; progress
and server warnings use the context logger. Deployment reads project resources;
deletion only needs the selected app context.

Function and actor deploy responses carry non-fatal server `warnings`. Keep them
in the response schema; `formatDeployResult` prints them under each result line.

## Branch targeting

Discover names with `base44 branches list --app-id <app-id> --json`.
The result contains `branches` with `name` and `status`, including main and active
feature branches. Choose the branch matching the user's request before editing.

`--branch <name>` is global, but currently supported only by sandbox commands.
`--branch feature/checkout` resolves an exact name within the selected app.
Missing or ambiguous names fail. `--branch main` explicitly targets main.
No checkout state is saved. IDs are internal; the CLI accepts branch names only.
For example: `base44 --branch feature/checkout sandbox read <path> --app-id <app-id>`.
Other commands (including `functions pull`, `functions list`, and `entities push`)
reject it before authentication or command execution, rather than silently targeting main.
There is no `entities pull` command; branch source files can be read through `sandbox read`.

To add support, set `supportsBranch: true` on the command and consume
`ctx.branchId`. First verify that every backend operation honors that scope;
accepting the query parameter alone is not proof of branch isolation.
Omitting the flag preserves existing main-app behavior.

## API commands (spec-driven)

`src/cli/commands/api/` (`catalog`, `search`, `grep`, `fetch`) is driven by the server's OpenAPI spec at runtime, with no per-endpoint code. The logic lives in `src/core/api-spec/`.

- The spec (`GET /api/openapi.json`) is cached per server under `~/.base44/cache/<server>/` for one hour; `--refresh` forces a download.
- Read-only comes from each operation's `security` list: `PersonalAccessTokenAuth: ["read_only"]` (the backend's `@read_safe`). `--read-only` filters or refuses by it; the server stays the real guard.
- `fetch` sends the path as is through `base44Client`, so every auth mode works. Don't add local validation; the server validates.
- `fetch` fills only `{app_id}`, from `--app-id` or the project, so an endpoint from `search` or `catalog` can be passed as is. Any other placeholder fails before sending, and `--read-only` checks the filled path.
- `fetch` reads the spec only for `--help` and `--read-only`, so a route newer than the cache still works. Both send nothing, so they run before the login check.
- `fetch` disables Commander's help option, so `--help` after a method and path can print that operation's contract.
- `fetch` has no timeout: a call such as a deploy can take minutes.
- `fetch` reads stdin only for `--body @-`. An agent harness can hold stdin open forever, so reading it unasked would hang the call.
- A failed `fetch` reports to telemetry without the request or response body, `--body`, `--form`, or the query string: any endpoint can carry secrets.

## Session import (`base44 sessions import`)

`src/cli/commands/sessions/import.ts` uploads one Claude Code or Codex session file to `POST /api/apps/{app_id}/imported/session-imports`; the logic is in `src/core/session-import/`. The backend parses the file and creates or continues the branch.

- **What's sent.** `core/session-import/slim.ts` keeps only what the backend's parser reads (`backend/app/user_apps/imported_apps/session_import/parsers.py` in apper): Claude Code messages with their text and image blocks, `tool_use` blocks with `id`, `name` and only the input keys that give edited paths and Artifact publishes, and the session id; Codex `session_meta`, user and assistant messages, and tool calls with `apply_patch` cut to its file headers and `open_in_codex` input kept. Tool output, thinking and every other line are dropped, about 90% of a long session. A change to that parser needs the same change here. The slimmed session can be up to 250 MB; over 50 MB it's gzipped (servers before 250 MB support read only plain files of up to 50 MB), and it's refused up front when even gzipped it leaves no room in the 95 MB request. Artifacts are found in the full session, before slimming.

- `--current` finds the running session: `CLAUDE_CODE_SESSION_ID` names `~/.claude/projects/*/<id>.jsonl`; otherwise `CODEX_THREAD_ID` (set by Codex; the rollout file name ends with it), else the newest `~/.codex/sessions/*/*/*/rollout-*.jsonl` whose `session_meta` cwd is this folder.
- A claude.ai link runs `claude --teleport <session_id> -p "Reply with OK."` in a temp clone of this checkout's `origin`, strips that exchange, then deletes the clone and its `~/.claude/projects` folder. Tests swap the binary with the `claudeBin` test override.
- **`--branch`.** The global `--branch` collects every value (`supportsBranch: "many"` skips its resolution to a Base Code branch), and the command sends each as a repeated `branches` multipart field. Only empty names fail locally; 422 `branch_not_on_github` (`details.branch_name`) means one isn't on GitHub. There is no push check: `--skip-push-check` is a hidden no-op so older copied prompts still run.
- **`source_branch`.** The current branch (`git rev-parse --abbrev-ref HEAD`, left out when detached) goes with the upload as a multipart field. The backend starts the new branch from it when it's on GitHub, otherwise from the branch recorded in the file, then the repo default.
- **Artifacts.** `core/session-import/artifacts.ts` finds the session's Claude Code `Artifact` publishes (`file_path`, no `action` or `publish`, no `asset`/`type_url`) and Codex `exec` calls that `open_in_codex` a `type: "file"` target, and reads only the paths those calls name (regular files). A deleted Claude Code file falls back to its last `Write` with no later `Edit`/`MultiEdit`; Codex has no fallback. In HTML, an `<img src>` that is a key of the publish's `files` becomes a `data:` URI of the mapped image. One file per path (the last call's id), newest 10, 10 MB each, html/htm/pdf/png/jpg/jpeg/gif/webp/txt/md/csv/json. Cloudflare refuses bodies over 100 MB and the server caps the request at 95 MB, so the oldest are dropped until the uploaded session (gzipped or not) + artifacts + a 1 MB margin fit. They go as repeated `artifacts` parts plus an `artifact_manifest` JSON (`tool_use_id`, `file_name` per part, in order), and neither is sent when there are none. The command prints what it sends and each skip with its reason; the response's `imported_artifacts`/`skipped_artifacts` are printed when non-zero and are in the `--json` output with `sentArtifacts`/`unsentArtifacts`.
- **`Idempotency-Key`.** Each run sends one fresh UUID on the upload, shared by any retry within the run, so a retried upload gets the first response back instead of creating a second branch. 409 `idempotency_key_in_use` means that first upload is still running.
- **Retries.** 503 `authority_unavailable` (GitHub rate-limited the server's repository access check) and 429 `rate_limited` (6 uploads per user per minute) are retried up to 3 times, waiting `Retry-After` seconds (60 when missing), and never past the key's 10-minute life. The server hands back both the import key and the `Idempotency-Key` on these, so each retry resends the same form and headers. The spinner shows each wait; tests skip it with the `skipRetryWait` test override, which the testkit sets by default. No other status is retried.
- **Per-command key auth.** `--token` is a one-time `b44imp_` key. The command is `requireAuth: false` and calls `ensureAuth` only without a key. The key goes through a bare `ky` call, never `base44Client`: its auth hook would replace the header, and its 401 handler would refresh and retry as the stored login.
- Errors are rebuilt as plain messages an agent can relay, with no request or response body (the body is the conversation). The action replaces the reported command context so the link and `--token` never reach telemetry.
- When the session's pushed branch already exists in Base Code, the upload answers 409 `branch_exists` with `details.branch_url`, and the command prints that link. A success with `continued: true` means Base Code continued on the session's own branch rather than creating one. When the success has `session_url` (with `session_id`), the printed link is that session instead of the branch.
- Importing a session again into an app whose branch for it is still active appends only the newer messages: the success has `reimported: true` and `turn_count` counts the new ones (0 prints "Nothing new to import"). 409 `session_changed` means the earlier messages no longer match (the dialog's Import into a new branch mints a key that imports it fresh); 409 `wrong_session` means the key was made for another session's branch; 409 `branch_busy` means the branch is running a turn; 409 `session_has_import` means the target Base Code session already holds an imported session.
- Codex cloud sets `CODEX_THREAD_ID` but keeps the conversation on OpenAI's side, so a thread id with no rollout file means Codex cloud, which can't be imported.
- Inside claude.ai (`CLAUDE_CODE_REMOTE`), a failed connection or a non-JSON 403 means the environment's network allowlist blocks Base44; the message says how to allow it.

## Auth status (`base44 whoami`)

`whoami` never starts a login (`requireAuth: false`). It asks `GET oauth/userinfo` through `base44Client`, so an expired token is refreshed as in any command. A refused session fails with `AuthExpiredError`; any other failure is reported as an `ApiError`, not as logged out.

## Command File Template

```typescript
// src/cli/commands/<domain>/<action>.ts
import type { Command } from "commander";
import type { CLIContext, RunCommandResult } from "@/cli/types.js";
import { Base44Command, runTask, theme } from "@/cli/utils/index.js";

async function myAction({ logger }: CLIContext): Promise<RunCommandResult> {
  const result = await runTask(
    "Doing something...",
    async () => {
      // Your async operation here
      return someResult;
    },
    {
      successMessage: theme.colors.base44Orange("Done!"),
      errorMessage: "Failed to do something",
    }
  );

  logger.success("Operation completed!");

  return { outroMessage: `Created ${theme.styles.bold(result.name)}` };
}

export function getMyCommand(): Command {
  return new Base44Command("<name>")
    .description("<description>")
    .option("-f, --flag", "Some flag")
    .action(myAction);
}
```

**Key rules**:
- Export a **factory function** (`getMyCommand`), not a static command instance
- Use `Base44Command` class
- Commands must NOT call `intro()` or `outro()` directly
- The action function must return `RunCommandResult` with an `outroMessage`
- Action functions receive `CLIContext` as their first argument (injected by `Base44Command`), followed by Commander's positional args and options
- Destructure what you need from `CLIContext`: `{ logger }`, `{ logger, isNonInteractive }`, or `_ctx` if nothing needed
- Use `.action(fn)` directly — no wrapper needed

## Base44Command Options

Pass options as the second argument to the constructor:

```typescript
new Base44Command("my-cmd")                                         // All defaults
new Base44Command("my-cmd", { requireAuth: false })                 // Skip auth check
new Base44Command("my-cmd", { requireAppContext: false })            // Skip app context resolution
new Base44Command("my-cmd", { fullBanner: true })                   // ASCII art banner
new Base44Command("my-cmd", { requireAuth: false, requireAppContext: false })
```

| Option | Default | Description |
|--------|---------|-------------|
| `requireAuth` | `true` | Check authentication before running, auto-triggers login if needed. A non-interactive run (no TTY, or `--json`) fails with `AuthRequiredError` instead |
| `requireAppContext` | `true` | Resolve the app ID from `--app-id`, `BASE44_APP_ID`, or `.app.jsonc`, then cache it for sync access via `getAppContext()` |
| `fullBanner` | `false` | Show ASCII art banner instead of simple intro tag |

`BASE44_APP_ID` is bound to the global `--app-id` option in `src/cli/program.ts`; Commander resolves it before `Base44Command` calls `initAppContext({ appId })`.

When the CLI runs in non-interactive mode (CI, piped output), all clack UI (intro, outro, themed errors) is automatically skipped. Errors go to stderr as plain text.

## Registering a Command

Add the import and registration in `src/cli/program.ts`:

```typescript
import { getMyCommand } from "@/cli/commands/<domain>/<action>.js";

// Inside createProgram(context):
program.addCommand(getMyCommand());
```

## CLIContext (Automatic Injection)

`CLIContext` is automatically injected as the **first argument** to all action functions by `Base44Command`. Destructure what you need:

```typescript
export interface CLIContext {
  errorReporter: ErrorReporter;
  isNonInteractive: boolean;
  distribution: Distribution;
  logger: Logger;
  app?: {
    id: string;
    projectRoot?: string;
  };
}
```

- Created once in `runCLI()` at startup
- `isNonInteractive` is `true` when stdin/stdout are not a TTY (e.g., CI, piped output, AI agents). Controls quiet mode — when true, all clack UI is suppressed.
- `logger` is a `Logger` instance — `ClackLogger` in interactive mode, `SimpleLogger` in non-interactive mode.
- `app` is set for commands with `requireAppContext: true`. Use `app.id` for the active app and `app.projectRoot` only when a local project was resolved.

### Using `isNonInteractive`

Destructure `isNonInteractive` from the context first argument:

```typescript
async function openDashboard({ isNonInteractive }: CLIContext): Promise<RunCommandResult> {
  if (!isNonInteractive) {
    await open(url); // Only open browser in interactive mode
  }
  return { outroMessage: `Opened at ${url}` };
}

export function getMyCommand(): Command {
  return new Base44Command("open")
    .description("Open something in browser")
    .action(openDashboard);
}
```

### Guarding Interactive Commands

Commands that use interactive prompts (`select`, `text`, `confirm`, `group` from `@clack/prompts`) **must** guard against non-interactive environments. Move the guard into the action function:

```typescript
async function myAction(
  { isNonInteractive }: CLIContext,
  options: MyOptions,
): Promise<RunCommandResult> {
  const skipPrompts = !!options.name && !!options.path;
  if (!skipPrompts && isNonInteractive) {
    throw new InvalidInputError(
      "--name and --path are required in non-interactive mode",
    );
  }
  if (skipPrompts) {
    return await createNonInteractive(options);
  }
  return await createInteractive(options);
}

export function getMyCommand(): Command {
  return new Base44Command("my-cmd", { requireAppContext: false })
    .option("-n, --name <name>", "Project name")
    .option("-p, --path <path>", "Project path")
    .action(myAction);
}
```

Commands that only use `logger.*` (display-only, no input) don't need this guard. See `project/create.ts`, `project/scaffold.ts`, `project/link.ts`, and `project/eject.ts` for real examples.

`project/create.ts` and `project/scaffold.ts` share their post-scaffold logic (push entities, deploy site, install skills, print summary) via `project/scaffold-shared.ts` — `create` mints a new app and rejects `--app-id`/`BASE44_APP_ID`, while `scaffold` reuses an existing app id (from `--app-id` or `BASE44_APP_ID`).

## runTask (Async Operations with Spinners)

Use `runTask()` for any async operation that takes time:

```typescript
const result = await runTask(
  "Deploying site...",
  async () => {
    return await deploySite(outputDir);
  },
  {
    successMessage: theme.colors.base44Orange("Site deployed!"),
    errorMessage: "Failed to deploy site",
  }
);
```

Avoid manual try/catch with `logger.message` for async operations -- use `runTask()` instead.

### Subprocess Logging

When running subprocesses inside `runTask()`, use `{ shell: true }` without `stdio: "inherit"` to suppress subprocess output. The spinner provides user feedback.

```typescript
await runTask("Installing...", async () => {
  await execa("npx", ["-y", "some-package"], {
    cwd: targetPath,
    shell: true,
  });
});
```

## Theming

All CLI styling is centralized in `src/cli/utils/theme.ts`. **Never use `chalk` directly.**

```typescript
import { theme } from "@/cli/utils/index.js";

// Colors
theme.colors.base44Orange("Success!")     // Primary brand color
theme.colors.links(url)                   // URLs and links

// Styles
theme.styles.bold(email)                  // Bold emphasis
theme.styles.header("Label")              // Dim text for labels
theme.styles.dim(text)                    // Dimmed text

// Formatters (for error display)
theme.format.errorContext(ctx)            // Dimmed pipe-separated context string
theme.format.agentHints(hints)            // "[Agent Hints]\n  Run: ..."
```

When adding new theme properties, use **semantic names** (e.g., `links`, `header`) not color names.

## Input Validation with Commander Hooks

Use `.hook("preAction", validator)` to validate command input (required args, mutually exclusive options) **before** the action runs. This keeps validation separate from business logic.

```typescript
function validateInput(command: Command): void {
  const { flagA, flagB } = command.opts<MyOptions>();
  if (!command.args.length && !flagA) {
    throw new InvalidInputError("Provide args or use --flag-a.");
  }
  if (command.args.length > 0 && flagA) {
    throw new InvalidInputError("Provide args or --flag-a, but not both.");
  }
}

export function getMyCommand(): Command {
  return new Base44Command("my-cmd")
    .argument("[entries...]", "Input entries")
    .option("--flag-a <value>", "Alternative input")
    .hook("preAction", validateInput)
    .action(myAction);
}
```

Access `command.args` for positional arguments and `command.opts()` for options inside the hook. See `secrets/set.ts` and `project/create.ts` for real examples.

## Rules (Command-Specific)

- **Command factory pattern** - Commands export `getXCommand()` functions (no parameters), not static instances
- **Use `Base44Command`** - All commands use `new Base44Command(name, options?)`
- **CLIContext as first arg** - All action functions receive `CLIContext` as their first argument (auto-injected). Destructure `{ logger }`, `{ logger, isNonInteractive }`, or use `_ctx` if nothing is needed. Use `.action(fn)` directly — no wrappers.
- **Use `logger` for output** - Never import `log` from `@clack/prompts` in command files. Use the `logger` from CLIContext so output works correctly in both interactive and non-interactive modes. Pass `logger` to helper functions as a parameter.
- **Task wrapper** - Use `runTask()` for async operations with spinners
- **Use theme for styling** - Never use `chalk` directly; import `theme` from `@/cli/utils/` and use semantic names
- **Use fs.ts utilities** - Always use `@/core/utils/fs.js` for file operations
- **Guard interactive prompts** - Commands using `select`, `text`, `confirm`, or `group` from `@clack/prompts` must check `isNonInteractive` (from CLIContext) and throw `InvalidInputError` if required flags are missing. Never let prompts hang in CI.
- **Consistent copy across related commands** - User-facing messages (errors, success, hints) for commands in the same group should use consistent language and structure. When writing validation errors, outro messages, or spinner text, check sibling commands for parity so the product voice stays coherent.
