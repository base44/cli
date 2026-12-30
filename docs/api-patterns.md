# Making API Calls

**Keywords:** API, HTTP, ky, base44Client, getAppClient, oauthClient, token refresh, snake_case, camelCase, Zod transform, schema.ts

The CLI uses `ky` HTTP clients from `packages/cli/src/core/clients/`. There are three clients for different contexts.

## Authenticated API Calls (Most Common)

```typescript
import { base44Client, getAppClient } from "@/core/clients/index.js";

// General Base44 API calls
const response = await base44Client.get("api/endpoint");
const data = await response.json();

// App-specific API calls (requires .app.jsonc with id)
const appClient = getAppClient();
const response = await appClient.get("entities");
const entities = await response.json();

// POST with JSON body
const response = await base44Client.post("api/endpoint", {
  json: { key: "value" },
});
```

## OAuth Endpoints (Login Flow Only)

```typescript
import { oauthClient } from "@/core/clients/index.js";

const response = await oauthClient.post("oauth/device/code", {
  json: { client_id: AUTH_CLIENT_ID, scope: "apps:read apps:write" },
});
```

Used only in `packages/cli/src/core/auth/api.ts` for the device code flow.

## Token Refresh

The `base44Client` automatically handles token refresh:
1. Before each request, checks if token is expired
2. If expired, refreshes token and saves new tokens
3. On 401 response, attempts refresh and retries once

## Environment-Supplied Credentials

### Workspace API keys

For machine-principal deploy flows, set `BASE44_API_KEY` to a workspace API key
(`b44k_...`). The shared `base44Client` sends this as the `api_key` header on
API requests and skips OAuth token refresh. This mode does not write
`~/.base44/auth/auth.json`; `base44 whoami` reports the key prefix instead.

Example:

```bash
BASE44_API_KEY=b44k_... BASE44_APP_ID=<app-id> base44 deploy --yes
```

Use this for CI or other non-interactive deployers that should act as a
workspace-owned machine principal rather than a human user.

### OAuth access/refresh tokens

For non-interactive flows (CI, agents, provisioning tools) that hand off an
app's credentials via the environment, the `ensureAuth` middleware calls
`seedAuthFromEnv()`: when `BASE44_ACCESS_TOKEN` is set, it decodes the JWT
(`sub` → `email`, `exp` → `expiresAt`; no signature check — the server
validates), pairs it with `BASE44_REFRESH_TOKEN`, and writes a standard
`~/.base44/auth/auth.json`, so everything downstream uses one file-based path.

When `BASE44_ACCESS_TOKEN` is set **without** `BASE44_REFRESH_TOKEN` (e.g. the
MCP `run_command` tool injecting a short-lived token into a shared app sandbox
for one command), it is held in memory for the current process only:
`readAuth()` returns it ahead of `auth.json`, it is never written to disk, and
`refreshAndSaveTokens()` returns `null` without refreshing, writing or deleting
anything, so on expiry the 401 surfaces and any stored login is left untouched.

The paired path overwrites an existing login when env vars are present; seeding
no-ops when the token lacks `sub`/`exp`. The seeded file looks like a normal login, so
a 401 refresh applies to it too; if refresh fails it deletes the file, which
self-heals on the next command (re-seeded from the still-present env vars). See
`seedAuthFromEnv()` in `core/auth/config.js`.

Credentials load from `.env`/`.env.local` at startup via `loadProjectEnvFiles()`
(`core/utils/env.js`), wired through `cli/bootstrap-env.js` as the first import
so it runs before the HTTP clients capture `getBase44ApiUrl()`. Precedence:
ambient `process.env` > `.env.local` > `.env`. The Stripe Projects CLI namespaces
its vars (`BASE44_PROJECTS_BASE44_*`), so the loader also copies those to the
bare `BASE44_*` names when the bare name is unset.

`base44 login --hostname <host>` is read from `process.argv` in the same
bootstrap file and written to `BASE44_API_URL` before anything else, so it wins
over the environment and env files. A bare hostname gets `https://`. Only
`login` takes the flag; a `--hostname` before `login` or on another command is
ignored by bootstrap and rejected by commander.

Login stores the host that issued the tokens as `apiUrl` in `auth.json`
(paired env tokens store the current host too). At bootstrap,
`loadSavedLoginApiUrl()` uses it as the base URL when neither the flag, the
environment nor an env file set one, and when no credential comes from the
environment (`BASE44_ACCESS_TOKEN`, `BASE44_API_KEY`). `readAuth()` throws
`AuthRequiredError` when the stored `apiUrl` differs from the current base URL,
so a token only reaches the host that issued it, and a failed refresh leaves
such a login in place. Logins saved before the field existed have no `apiUrl`
and are used with whatever host is current.

## API Response Transformation (snake_case to camelCase)

The Base44 API returns snake_case keys, but the CLI uses camelCase. Use Zod's `.transform()` to convert:

```typescript
// In schema.ts - define schema with snake_case, transform to camelCase
export const ProjectSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    user_description: z.string().optional().nullable(),
    is_managed_source_code: z.boolean().nullish(),
  })
  .transform((data) => ({
    id: data.id,
    name: data.name,
    userDescription: data.user_description,
    isManagedSourceCode: data.is_managed_source_code ?? undefined,
  }));

export type Project = z.infer<typeof ProjectSchema>;
```

**Important**:
- `z.infer<typeof Schema>` gives the **transformed** type (camelCase)
- Test mocks should use **snake_case** (matching the real API); Zod handles the transformation
- **Optional response fields are `.nullish()`, not `.optional()`** - the API sends a missing value as `null` as often as it omits the key (e.g. `user_email` on a connector with no stored account), and `.optional()` rejects `null`, failing the whole command. Normalize with `?? undefined` in the transform so consumers see `T | undefined`. Keep `.nullable()` without `?? undefined` only where `null` itself means something to the caller
- See `packages/cli/src/core/auth/schema.ts` and `packages/cli/src/core/site/schema.ts` for more examples

## API Error Handling Pattern

When making HTTP requests, use `ApiError.fromHttpError()` to convert HTTP errors:

```typescript
import { getAppClient } from "@/core/clients/index.js";
import { ApiError, SchemaValidationError } from "@/core/errors.js";
import { MyResponseSchema } from "./schema.js";

export async function myApiFunction(data: MyData): Promise<MyResponse> {
  const appClient = getAppClient();

  let response;
  try {
    response = await appClient.put("endpoint", { json: data });
  } catch (error) {
    throw await ApiError.fromHttpError(error, "performing action");
  }

  const result = MyResponseSchema.safeParse(await response.json());
  if (!result.success) {
    throw new SchemaValidationError("Invalid response from server", result.error);
  }

  return result.data;
}
```

This pattern ensures:
- HTTP errors are converted to structured `ApiError` instances with status codes
- 401 errors automatically hint the user to run `base44 login`
- Response data is validated with Zod before use

## Live function logs

`logs --follow` opts in to `X-Base44-Log-Handoff: 1` in
`src/core/resources/function/stream-api.ts`. On `rotate`, open one replacement
with the same filters while reading the current stream. Wait for `ready` and a
shared SSE ID before retiring a busy stream. A quiet stream can reach its
scheduled end while its replacement is ready. IDs apply only to live delivery.
Keep them out of stdout and never merge rows by timestamp or text.
If there is a break in coverage, warn on stderr and reconnect. Older servers
skip the handoff. `--since` selects the separate polling path.
