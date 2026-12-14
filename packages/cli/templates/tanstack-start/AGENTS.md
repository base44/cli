# AGENTS.md

## Project Context

This is a Base44 app repository built with **TanStack Start** (React 19, plain JavaScript — no TypeScript): file-based routes, server functions and server routes, server-side rendering by default. Treat it as user-owned application code, keep changes focused on the user's request, and preserve the conventions below.

Start with `README.md` for local setup. The **Base44 CLI Workflow** section below is how you run, check and ship this app.

## Base44 References

- CLI overview: https://docs.base44.com/developers/references/cli/get-started/overview.md
- Agent skills: https://docs.base44.com/developers/backend/overview/skills.md

If your agent supports Agent Skills, install or update Base44 skills before Base44-specific work:

```bash
npx skills add base44/skills
```

The `base44-platform-*` skills are written for apps the Base44 builder edits in its cloud sandbox. Their TanStack references hold this app's conventions, but where they differ from this file, this file wins:

- Files: this is a local git repository. Nothing is committed, synced or checkpointed for you, and nothing goes live until you run `base44 deploy` (or `base44 entities push` for entities alone).
- Auth: this starter does not ship the builder's MFA screens (`MfaPage`, `MfaFlow`, `MfaManage`, `@/lib/authMfa`, `@/lib/authMfaFlow`) and has no `/mfa` route. Do not create them or wire their calls; the auth pages below hand a sign-in that needs a second factor to the platform's own MFA page.
- The agent-profile lookup and custom-auth enrollment checks are builder concepts: follow **Adding Authentication** below instead.

## Key Files

- `src/routes/__root.jsx`: the HTML document (`<html>`, `<head>` via `HeadContent`, `<Scripts />`) and the providers. There is **no `index.html`**.
- `src/routes/*.jsx`: one page per file (`index.jsx` → `/`, `posts.$id.jsx` → `/posts/$id`). `src/routes/api/*.js`: server routes (raw HTTP endpoints). `src/routeTree.gen.ts` is generated on every dev/build run — never edit or commit it (it is the one TypeScript file, owned by the router plugin).
- `src/lib/server-fns.js`: server functions (`createServerFn`), the data layer pages call.
- `src/start.js`: the Start instance; it applies `src/lib/auth-middleware.js` — `authMiddleware` to every server function and `base44RequestMiddleware` to every request — so each server function and server route handler gets `context.getBase44()` (returns a server-side SDK client acting as the visitor, created on first call) without opting in. Only call it when the handler needs Base44 — it requires the platform headers, and a handler that never calls it must still answer without them.
- `src/lib/auth-middleware.js`: the server-side SDK client, built from the platform headers with `createClientFromRequest` and handed to every server function and server route as `context.getBase44()`. `src/api/base44Client.js`: the browser SDK client, same as the Base44 SPA template — leave it at that path, the builder tooling probes it.
- `src/lib/AuthContext.jsx`: client-side session (`useAuth()`: `user`, `isAuthenticated`, `isLoadingAuth`, `authError`, `refresh`, `logout`, `navigateToLogin`), resolved after hydration as `authQuery` in the router's QueryClient (one `/me` call per page load when an access token is present, none for anonymous visitors; shared with the login gate, which reads it from the router context).
- `src/components/auth/`: auth boilerplate — the auth pages and a login gate. Nothing imports it until you wire it in; see **Adding Authentication**.
- `__root.jsx` renders `<Base44Scripts />` (from `base44:document`, a virtual module the Base44 Vite plugin serves) in `<body>` right before `<Scripts />`: the builder and analytics hooks an `index.html` app gets injected. Keep it there — never in `head()` (the preview proxy prepends its own scripts to `<head>`, which breaks React hydration of any script rendered there) and not after `<Scripts />` (module scripts run in document order, so the error handlers must come before the app entry). Keep `data-react-root` on `<body>` too; the builder's preview bridge reads it.
- App chrome: the starter has none. A shared header or nav is a component the app writes, rendered around `<Outlet />` by a layout route, so the auth pages stay outside it: `__root.jsx` while the app has no auth routes; `_authed.jsx` once it has them, with gated pages under `_authed/`; and if it also keeps public pages, a pathless `_site.jsx` rendering the same component, with those pages under `_site/`. The home page (`/`) is one file — `index.jsx`, `_authed/index.jsx` or `_site/index.jsx`: move it there, never copy it.
- `src/components/ui/`: shadcn/ui kit (JSX, shared with the Base44 SPA template). `src/index.css` + `tailwind.config.js`: design tokens.
- `vite.config.js`: `base44()` (sandbox/platform wiring), `cloudflare({ viteEnvironment: { name: "ssr" } })`, `tanstackStart()`, `react()`. The Cloudflare plugin runs the server in `workerd` and emits the build Base44's publish reads. Do not remove or reorder any of them. Keep `PREBUNDLE`: Vite bundles every runtime dependency in `package.json` at startup, for the browser and the server, so a package first imported mid-session can't make the server render load a second React. A new dependency joins it automatically.
- `wrangler.jsonc`: the Worker's entry (`@tanstack/react-start/server-entry`), compatibility date and `nodejs_compat`. Keep `main` and `nodejs_compat`. Bindings and `vars` in it are not deployed: secrets come from the Base44 dashboard / `base44 secrets set`.

## Adding Authentication

The starter ships no sign-in UI and no auth routes. `AuthProvider` resolves the visitor and `useAuth()` exposes it; everything else is boilerplate in `src/components/auth/` that renders nothing until a route or the header uses it. Wire in only what the app needs, and keep the components' flows, SDK calls and `returnTo` handling when you restyle them.

- **Sign-in entry point**: a Sign in button calls `useAuth().navigateToLogin()`, which sends the visitor to `/login` and back to the current page; Sign out calls `useAuth().logout()`. On an app with its own auth pages `/login` is the app's route below; otherwise the platform serves it.
- **Gated pages**: create the login gate once, then put every page that requires a session under `src/routes/_authed/` (`_authed/dashboard.jsx` → `/dashboard`). The gate resolves the session before any child loader runs, sends a signed-out visitor to `/login?returnTo=…` and shows the not-registered screen to a Base44 user who is not a user of this app; children read the visitor with `Route.useRouteContext().user`. Never re-implement the gate in a page.

```jsx
// src/routes/_authed.jsx
import { createFileRoute } from "@tanstack/react-router";
import { AuthGateError, requireSignedIn } from "@/components/auth/AuthGate";

export const Route = createFileRoute("/_authed")({ ssr: false, beforeLoad: requireSignedIn, errorComponent: AuthGateError });
```

- **The app's own auth pages**: by default `/login` is the platform's hosted page, so a new app needs no auth routes. Add the app's own pages only when the user asks for custom sign-in or sign-up screens; then create all four routes together, even when only one was asked for — each page links to the others and the reset email targets `/reset-password`. Each route file only wires a page component from `src/components/auth/`:

| Route file | Path | Component |
| --- | --- | --- |
| `src/routes/login.jsx` | `/login` | `LoginPage` |
| `src/routes/register.jsx` | `/register` | `RegisterPage` (register → email code → `verifyOtp` → `setToken`; never sign in right after `register`, the account is unverified) |
| `src/routes/forgot-password.jsx` | `/forgot-password` | `ForgotPasswordPage` |
| `src/routes/reset-password.jsx` | `/reset-password` | `ResetPasswordPage` (reads `?token=`) |

```jsx
// src/routes/login.jsx — the other three follow the same shape
import { createFileRoute } from "@tanstack/react-router";
import { LoginPage } from "@/components/auth/LoginPage";

export const Route = createFileRoute("/login")({ ssr: false, head: () => ({ meta: [{ title: "Sign in" }] }), component: LoginPage });
```

  These pages render full-screen: keep them outside any layout route that renders app chrome (header, nav). Every page honors a same-origin `returnTo` (and the platform's `from_url`) via `safeReturnTo()` from `src/lib/authReturnTo.js` — keep that, never hardcode `/`.
- **MCP consent**: an app with an MCP server needs `src/routes/oauth/consent.jsx` (`/oauth/consent`) rendering `ConsentPage`, with `ssr: false`. It handles the signed-out case itself, so keep it outside `_authed/`.

## Server Security

- Every server function and every server route is a public HTTP endpoint: anyone can call it directly, with any input, without going through your pages. A page's `beforeLoad`, redirect or hidden button protects nothing on the server.
- `authMiddleware` only forwards the visitor's token; it does not reject anyone. A server function that needs a signed-in caller adds `.middleware([requireUser])` (from `src/lib/auth-middleware.js`) and reads `context.user`. Then check that this user may touch the records it asks for (owner, membership or role) before reading or changing them.
- Validate input with `.validator(...)` (zod is installed) — never trust ids, emails or roles sent by the caller.
- `context.getBase44().asServiceRole` bypasses every entity access rule. Use it only after `requireUser` plus an ownership/role check, or in a webhook that verifies its signature — never in a handler an anonymous caller reaches, and never to "fix" a page that renders empty for anonymous visitors.
- Every record carries built-in `created_by` (the creator's email) and `created_by_id`. A `read` rule of `true` lets anyone who can call the API read them with the SDK, so a server function returns only the fields a page needs, and an entity whose creators should stay private gets a narrower `read` rule. For signed-in users only, use `{ "$or": [ { "user_condition": { "role": "user" } }, { "user_condition": { "role": "admin" } } ] }` (add any custom role the app uses). `user_condition` matches plain values exactly: a `{{user.…}}` template inside it is not resolved, so it never matches.
- Bound every input of a credit-spending function: `.max()` on strings and arrays, `z.enum` for choices.
- The app's own code calls the server only through server functions, never by fetching one of its own routes. A server route (`src/routes/api/*`) is for a URL something else requests: a webhook or callback another service calls, a link or image the browser loads by itself (`<a href>`, `<img src>`), a feed or a public API. Those requests carry no visitor token, so such a route is public, verifies a webhook signature, or checks a short-lived signed token a server function issued. A route whose callers do send a Base44 token adds `server: { middleware: [requireUserRoute], handlers }` (from `src/lib/auth-middleware.js`): it answers anonymous callers with 401 and sets `context.user`. Put it only on `src/routes/api/*` files — a route's middleware also runs for every route under it.
- Never forward, log or return incoming request headers: the platform's request headers carry a service credential for this app.
- Secrets: set them with `base44 secrets set` and read them in server code only, with `import { secrets } from "base44:runtime"` → `secrets.get("NAME")` (never `process.env`). Anything under `import.meta.env.VITE_*` is compiled into the browser bundle — never put a secret there.
- A route that opts into shared caching (`Cache-Control: public` / `s-maxage` in `headers()`) must render the same HTML for everyone: no per-user data and no `asServiceRole` reads in its loader.

## AI Features

- TanStack AI is installed (`@tanstack/ai`, `@tanstack/ai-openai`, `@tanstack/ai-react`) and runs on the Base44 AI gateway: no API key, usage billed to the app's AI credits. In server code only, build the adapter with `gatewayModel(context.getBase44())` from `src/lib/ai.server.js`. It calls the gateway as the app (service role), since an owner can restrict the gateway to server-side calls, so authenticate the caller before calling it. Tools keep using `context.getBase44()` and act as the caller. Keep model `"automatic"` unless the task needs a specific one; named models cost more credits.
- Every AI call spends the app owner's credits, so an AI endpoint follows the Server Security rules above: sign-in required, input validated, and the loop bounded with `agentLoopStrategy: maxIterations(n)`.
- A chat UI streams from a server function: its handler returns the `chat(...)` stream, and `useChat` reads it through `fetcher`. Tools are ordinary server code and run as the signed-in caller:

```js
// src/lib/chat.js
import { chat, maxIterations, toolDefinition } from "@tanstack/ai";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { gatewayModel } from "@/lib/ai.server";
import { requireUser } from "@/lib/auth-middleware";

export const chatWithAssistant = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .validator(z.object({ threadId: z.string().max(100), messages: z.array(z.any()).max(40) }))
  .handler(({ data, context }) => {
    const base44 = context.getBase44();
    const listOrders = toolDefinition({
      name: "listOrders",
      description: "The caller's recent orders, optionally filtered by status",
      inputSchema: z.object({ status: z.string().optional() }),
    }).server(({ status }) => base44.entities.Order.filter(status ? { status } : {}, "-created_date", 20));

    return chat({
      adapter: gatewayModel(base44),
      threadId: data.threadId,
      messages: data.messages,
      systemPrompts: ["You help customers with their orders."],
      tools: [listOrders],
      agentLoopStrategy: maxIterations(5),
    });
  });
```

- In the page, `useChat` streams the reply. Messages are `{ id, role, parts }`; render `part.content` for `part.type === "text"`. Give the page `ssr: false`, as for any per-user page.

```jsx
import { useChat } from "@tanstack/ai-react";
import { chatWithAssistant } from "@/lib/chat";

const { messages, sendMessage, isLoading } = useChat({
  threadId: "assistant", // required: a stable id per conversation, e.g. the conversation record's id
  // send only the recent history: the server caps it, and a long chat would otherwise fail every turn
  fetcher: ({ threadId, messages }, { signal }) =>
    chatWithAssistant({ data: { threadId, messages: messages.slice(-40) }, signal }),
});
```

- For AI work without a chat (summaries, classification, background agents), call `chat({ adapter, threadId, messages, outputSchema })` inside a server function and return the parsed object it resolves to; `outputSchema` is a zod schema, e.g. `z.object({ summary: z.string() })` for free text. Every `chat()` call needs a non-empty `threadId` (any stable id for the conversation or job).

## Base44 CLI Workflow

- **Run it**: `npm ci` once, then `base44 dev`. It starts a local Base44 backend (entities, auth, integrations, seeded with your account as admin) and this app's dev server (`npm run dev`, the `serveCommand` in `base44/config.jsonc`) behind **one URL — open the one `base44 dev` prints**, not Vite's own port. That front door hands every request the platform's SDK headers, so `context.getBase44()` in server functions and server routes talks to the local backend exactly as it talks to Base44 in production. `base44 dev --remote` runs the same front door against the live app's data instead.
- **Signing in locally**: `/login` under `base44 dev` is the CLI's sign-in page (unless the app has its own), which signs you in as the account the CLI is logged in with, an admin of the local data. `useAuth().navigateToLogin()` gets there, so signed-in features can be tested on a public app too.
- **Local data is temporary**: it lives in memory. Restarting `base44 dev` clears it, and editing a file in `base44/entities/` clears it too. Recreate test records through the app after either.
- **Verify before finishing**: `npm run build` and `npm run lint` must pass. Then exercise what you changed through the `base44 dev` URL — load the page (it is server-rendered, so a broken loader fails the HTML request), submit its forms, and call any server route you added (`curl <dev-url>/api/<name>`).
- **Data models**: entities live in `base44/entities/*.jsonc` (full JSON schema plus `rls` access rules). `base44 dev` picks them up locally; `base44 entities push` (or `base44 deploy`) sends them to Base44.
- **Secrets**: `base44 secrets set NAME=value` stores one for the deployed app; read it in server code with `secrets.get("NAME")` from `base44:runtime`. Under `base44 dev` server code runs in `workerd`, which reads local values from `.dev.vars` (`NAME=value` lines, git-ignored).
- **Deploy**: a build is a Cloudflare Worker, deployed by the commit it was built from — commit first, then `base44 deploy -y --build --git-hash $(git rev-parse HEAD)`. That pushes entities and other resources, builds, uploads the Worker and its assets, and publishes; it prints the app URL. Redeploying needs a new commit.
- **No backend functions**: this app's server code is its server functions and server routes. Do not add `base44/functions/` — anything a backend function would do is a server function here.

## Working Notes

- `npm run dev` runs the TanStack dev server (Vite); server code runs in `workerd`, exactly as in production.
- `npm run build` emits `dist/client` (static assets), `dist/server` (the Worker) and `.wrangler/deploy/config.json` (what publish reads). Never commit any of them.
- Read secrets inside a handler with `secrets.get("NAME")` from `base44:runtime`. Never from client code.
- Data flows through the router: `loader` + `Route.useLoaderData()` for reads, `useServerFn` + TanStack Query mutations for writes. Every server function and server route already runs as the caller through `context.getBase44()`. The router creates the `QueryClient` per request (`src/router.jsx`); never share one across requests with a module-level client. To read through TanStack Query instead, prefetch in the loader with `context.queryClient.ensureQueryData(options)` and read the same options with `useSuspenseQuery` in the component: `setupRouterSsrQueryIntegration` sends the server-fetched cache to the browser, so it is not fetched twice. That cache is embedded in the HTML, so the shared-cache rule above applies to it.
- `ssr: false` only on pages that need the signed-in user, so personal data never lands in cacheable HTML, and on the auth pages and `oauth/consent` as wired above; every other page (home, listings, details, tools, pages with only browser state) stays SSR'd and may opt into edge caching via the route's `headers()` (`Cache-Control: public, s-maxage=…`).
- Server and first client render must match: read `window`, `document` and browser storage only in effects and handlers (never in render or a `useState` initializer), and format dates and numbers with an explicit locale and time zone.
- `/api/apps/**`, `/api/app-logs/**` and `/ws-user-apps/**` belong to the Base44 platform API — never define routes under them.
- Prefer the Base44 CLI (`base44 dev`, `base44 deploy`, `base44 secrets set`) over adding npm scripts for Base44 tasks.
- The starter's home page (`src/routes/index.jsx`) and its `Task` entity are an example: replace them with the app being built rather than building around them.
- Run `npm run lint` before finishing code changes. Write JavaScript/JSX only — no `.ts`/`.tsx` files and no type annotations (the generated `src/routeTree.gen.ts` is the sole exception and is never hand-edited).
