# Deployments

**Keywords:** deployments, full-stack, Cloudflare Workers, wrangler, no_bundle, asset manifest, hash, git hash, commit, buckets, presigned, S3, upload session, finalize, .assetsignore, negation, concurrency, .wrangler/deploy/config.json, static site, publish, --publish, target, private source maps, source_maps, source_map_uploads, .base44/source-maps

Deployments ship an app's built output addressed by the commit that produced it. This is a transport of the site module, not a module of its own, so it lives directly in `src/core/site/`: `deployment.ts` (the flow), `wrangler-config.ts` (artifact detection), `modules.ts` (worker module collection), `manifest.ts` (asset walk + hashing), `upload.ts` (bucket and presigned uploads), `git-hash.ts` (the commit address), with the requests and responses in the shared `api.ts` / `schema.ts` next to the legacy tar.gz upload.

**One flow, one `createDeployment()` call.** Whether the build carries a user worker changes only what that call sends, so there are no parallel full-stack and static flows to keep in step: `deployToDeployments()` checks for a worker itself, and a worker's `config` (framework builds — React Router 7, TanStack Start, Astro 6, vinext — anything built with `@cloudflare/vite-plugin`) is what makes the server answer with the `cf` arm. No worker means no `config` and the `s3` arm. That is also the progressive-upgrade path: when a static app adopts a server framework, its emitted wrangler artifact starts being detected, the create request starts carrying the worker config, and the server flips arms — one CLI protocol, zero CLI change.

Everything downstream follows from the server's answer rather than from a decision of ours: `uploadDeploymentAssets()` dispatches on the `asset_uploads` discriminant, and `finalizeDeployment()` takes whichever payload completes the deployment (worker modules, or the index.html sentinel). The only place the two shapes are spelled out is where the protocol itself differs — the finalize form in `api.ts`.

**Deploying and publishing are separate acts.** A deployment is addressed by the commit that produced the build: the server derives the deployment id from `git_hash`, so one commit means one deployment and re-deploying a commit is idempotent. For a static build the server keeps the build a commit already has: the same build again is a no-op, and a different one is refused with `error.code` `deployment_already_exists`, which `createDeployment()` turns into `DeploymentExistsError` (`DEPLOYMENT_EXISTS`, with a hint to re-run with `--overwrite`). `--overwrite` sends `overwrite: true`, and the server replaces the whole build. Two builds of one commit can differ (each build environment bakes its own values into the bundle), so one build's entry point cannot be served from the other's files. Making a commit's build the one production serves is a second call: the builder's own publish, `POST /deploy` with `{ git_commit_hash }` instead of a saved version (`publishDeployment()` in `api.ts`, which then reads the app's URL from `published-url`). The server takes a commit only for an app whose source Base44 does not manage, and refuses it with `error.code` `git_commit_hash_not_supported` otherwise: a builder-managed app is published from the builder, where checkpoints and branch rules live.

**This lane is opted into with `--git-hash`, and only with it.** Nothing is inferred from the local checkout: without the flag both commands keep the legacy tar.gz upload, which goes live as it always did. With it, which command publishes is not a style choice:

- **`base44 deploy --git-hash` always publishes.** It is the door a developer uses on their own project, where the archive upload always left the app live.
- **`base44 site deploy --git-hash` does not** (`--publish` asks for it, and the command says so when it leaves production alone). Its main caller is the platform's own build step, which builds a builder-managed app and repoints production itself; publishing there would fail those apps outright.

There is still no promote/rollback surface: rolling back is publishing an earlier commit.

## The Git Hash

Only `--git-hash` supplies it; `git rev-parse HEAD` is never consulted for a deployment (versions still read it, as provenance — `resolveProvenanceCommit()`). A non-hex value is rejected by the option's `argParser` before the action even runs — `isGitCommitHash()` in `src/core/utils/git.ts`, pattern `^[a-fA-F0-9]{7,64}$`, the same validation as the server.

## Artifact Detection

The transport is **not** picked from the artifact: every site deploy goes through the deployments API. Detection decides only what the create call *sends* — a worker config or none — inside `deployToDeployments()`. A deploy needs no `site.outputDirectory` when the build emitted a worker, since the worker brings its own assets directory, and `hasResourcesToDeploy()` counts such a build as a site for the same reason.

`detectFullStackArtifact(projectRoot)` looks for exactly one thing: `.wrangler/deploy/config.json`, the redirect file emitted by `@cloudflare/vite-plugin` builds. Its `configPath` points at the generated `wrangler.json`, **relative to the redirect file's directory**.

A hand-authored root `wrangler.jsonc` / `wrangler.json` / `wrangler.toml` is **not** an artifact. Those are written for wrangler's own bundler, which this path never runs — so they'd fail the `no_bundle` gate below anyway, and detecting one would only hijack the deploy away from the static upload the project actually wants.

The resolved config must have `no_bundle: true`; otherwise the deploy fails with "this framework's output requires bundling; not yet supported". Only the fields a deploy acts on are declared in the schema — bindings (`kv_namespaces`, `d1_databases`, `durable_objects`, `queues`, ...) and the worker `name` are ignored outright: not forwarded, not validated, not warned about. `vars` are dropped the same way — a worker's environment is the app's secrets and built-ins, so a deploy never forwards them and `ResolvedWranglerConfig` does not even carry them. `_headers`/`_redirects` contents and `run_worker_first` route arrays are the exception that still warns (no server-side support yet), since dropping them silently would change how the worker serves. A missing `nodejs_compat` flag is passed through untouched: the config is generated, so the fix belongs in the framework's Cloudflare adapter settings.

## API Contract (app-scoped, via `getAppClient()`)

1. `POST deployments` — JSON body: `git_hash` (required), `config` (`main`, `compatibility_date`, `compatibility_flags`, `assets` — Cloudflare's own vocabulary: `html_handling`, `not_found_handling`, `run_worker_first` bool; **omitted entirely for a static-site deploy** — the presence of a worker config is what selects the storage target server-side), `asset_manifest` (`{"/path": {hash, size}}`), `overwrite` (optional; replace the commit's existing static build). The response is `{deployment_id, session_id, asset_uploads}` where `deployment_id` is a handle for the rest of the flow (no URL, no script name), `session_id` identifies this attempt's upload session, and `asset_uploads` says where the assets still owed should go, discriminated on `type`:
   - `{type: "cf", url, jwt, buckets}` — a worker deploy: `buckets` are asset hashes grouped by Cloudflare, `url` is Cloudflare's assets upload endpoint, `jwt` is the upload-session token.
   - `{type: "s3", uploads: [{path, content_type, content_length, url}]}` — a static deploy: one presigned S3 PUT per asset still to upload, **always excluding `/index.html`** (finalize writes it).
   - `null` — nothing owed: no assets, or the commit already has this exact build (re-deploying a commit is idempotent).
2. **Asset upload — bytes never pass through the backend.** cf: for each bucket, `POST` multipart/form-data **directly to the given `url`** with `?base64=true` and `Authorization: Bearer <jwt>`; each field: name = file hash, value = base64 file bytes, contentType = the file's real MIME type. A 401/403 maps to "upload session expired — rerun deploy". Whichever bucket reply completes the manifest carries `{"result": {"jwt": "<completion token>"}}`. s3: each upload's raw file bytes are `PUT` directly to its presigned `url` with the signed `content_type` sent verbatim (the URL also signs `content_length`, so the body must be exactly the declared bytes) — the URL itself is the credential, so no auth headers and never the app client.

   Both arms are the same shape: `pMap` for concurrency and ky's own retry (`UPLOAD_RETRY`) for attempts — no hand-rolled loops, no `setTimeout` sleeps. ky retries network errors and its default status codes only (408/413/429/500/502/503/504), which is exactly what these uploads want: an expired credential (401/403) fails fast instead of burning every attempt, and a 429 waits out the server's `Retry-After` rather than a delay we invented. **The cf arm must name `methods: ["post"]`** — POST is absent from ky's default retry methods, so bucket uploads would otherwise never retry at all. ky clones a pristine request before sending, so a FormData body survives being resent.

   Concurrency defaults to `DEFAULT_UPLOAD_CONCURRENCY` (3) and is overridable with `--concurrency <n>`, capped at `MAX_UPLOAD_CONCURRENCY` (50) because each worker holds a whole file in memory.
3. `POST deployments/{id}/finalize?session_id={session_id}` — multipart; `session_id` echoes what create returned and is **required on both arms**: the deployment id derives from the commit, so two deploys of one commit share it, and the session id is what addresses this attempt's own uploads. The body shape follows which arm the request selected:
   - **worker**: field `payload` = JSON `{"completion_jwt": string|null}` plus one file field per module (name = module path, contentType `application/javascript+module` for esm / `application/source-map` for `.map`). `completion_jwt` is null when `asset_uploads` came back null — the server holds the session token that completes the asset set. Bundle cap: 50 MB.
   - **static**: exactly one file field named `index.html` carrying the index.html bytes (contentType `text/html`) — no `payload`, no modules. index.html is the sentinel that completes the deployment, which is also why it never appears in the uploads.

   Returns `{deployment_id}` for both.

## Private Source Maps

When `@base44/vite-plugin` left a build's private maps in `.base44/source-maps/` with a `manifest.json` (`BASE44_PRIVATE_SOURCE_MAPS=1`), `deployToDeployments()` declares them on create and uploads them before finalize, the way a version does ([Versions → Private source maps](versions.md#private-source-maps)) and through the same code in `core/source-maps/`. The server side is base44-dev/apper#48952.

- **Matched against what this deployment serves.** `collectSourceMaps` is given the manifest's paths without their leading `/` — the output directory's for a static build, the Worker's **assets directory**'s for a Worker build, since a manifest's `bundle` is relative to the folder the files are served from. An entry naming anything else (a Worker module, a file from an earlier build) is skipped with the usual summary warning.
- **Create.** `source_maps: [{bundle, size, digest}]`, `digest` the full `sha256:<hex>` of the map's bytes. **Only when there is at least one map to declare**: with no manifest, an unreadable or leftover one, or one with no maps, the request is byte for byte what it was before — no `source_maps` key. This is a choice, not a requirement: the deployments API ignores a field it predates. It differs from the version lane, which must send `[]` for an empty manifest.
- **Upload.** The response's `source_map_uploads: [{bundle, url, content_type, content_length, checksum_sha256}]` are paired with the declared maps by `bundle`, after the assets have uploaded and before finalize, at the deploy's `--concurrency`, within the shared 60s deadline for the map phase (30s an attempt), so maps can never push a sandbox build past its timeout. Each map is PUT with the signed `Content-Type` and `x-amz-checksum-sha256` sent verbatim, and a body of exactly `content_length` bytes. A server that predates maps answers without the field; that is no uploads.
- **Never fatal.** A declared map with no upload was left out by the server (too large, past the build's allowance, or naming no deployed file): nothing is sent, and the count is one warning. When the server signs **no** upload at all, the warning says only that: an unchanged redeploy whose maps are already stored and an older server answer the same way, and neither is a refusal. A PUT that fails after its retries, or is dropped at the deadline, is a warning too; finalize records that map as omitted.
- **Never assets, never modules.** Files under `.base44/source-maps/` are dropped from the asset walk (`buildAssetManifest`'s `exclude`) and from the Worker's modules (`collectModules`'s `exclude`, from `resolveFullStackBuild`), which only matters when the assets or Worker directory contains the project root. This is unrelated to a Worker's own `.map` modules below, which are unchanged.

## Asset Manifest & Hashing

`hash = first 32 hex chars of sha256(utf8(app_id) || raw file bytes)` — see `hashAsset()` in `src/core/site/manifest.ts`. The app-id salt is a cache-poisoning defense: a tenant can only produce hash collisions with its own files.

The assets directory (from the worker's `assets.directory` relative to the config dir, else `site.outputDirectory`) is walked with `globby` (`**/*`, dotfiles included, symlinks not followed). `.assetsignore` at the root is honored via globby's `ignoreFiles`, which parses it with the `ignore` package — the same library wrangler uses — so it gets real gitignore semantics: anchoring, directory patterns, `**`, literal braces/extglobs, and **negation** (`!.dev.vars.example` after `.dev.vars*`). Do not translate the patterns by hand, and do not pass globby's `ignore` option alongside `ignoreFiles`: globby globs for ignore files using that option, so it would then find none and silently apply no patterns at all. `.assetsignore` itself, `wrangler.json`, and `.dev.vars` are dropped from the results by name instead. There is no per-file size limit — files are hashed by streaming them in chunks, so an asset is never held whole in memory at manifest time; total file count is capped at 100,000. Manifest keys are `/`-prefixed forward-slash paths.

Content types are computed per file (`getAssetContentType()`) **only for the cf arm**, where each multipart part declares its own MIME type. The s3 arm never uses them: the server decides each asset's Content-Type, signs it into the presigned URL, and the CLI echoes it verbatim — deriving our own value would 403 on any mapping difference.

## Module Collection

Entry = `main` from the wrangler config. With `no_bundle: true`, every file under the config dir matching the `rules` globs is included, excluding `wrangler.json` and `.dev.vars`, preserving relative paths as module names. `.map` files next to modules (or all of them when `upload_source_maps` is set) are included as `sourcemap`. Total module payload is capped at 40 MB client-side (the server enforces 50 MB).

## Command UX

**`base44 site deploy [--git-hash <hash>] [--concurrency <n>] [--build|--no-build] [--publish] [--overwrite]`** — the optional build step is `maybeBuildBeforeDeploy` (`--build` forces it, `--no-build` skips it, otherwise an interactive ask whenever the project has a `site` block, since `buildCommand` defaults inside one). It runs **before** the deploy confirmation, so the prompt is the last gate before anything leaves the machine. Progress: "Found N static assets (M new)" → "Uploaded X of Y assets" → "Uploaded X of Y source maps" (only when the build has some) → "Deploying worker (K modules)…" (only when there is one) → outro `Deployment <id> (commit <hash>)`. Under `--json`, stdout is a single `{deploymentId, gitHash, published}` document.

**"Site" is the only word for it in user-facing copy.** A site is whatever we deploy, worker or no worker, so the prompt, spinner, success line and errors say "site" and never distinguish the two — the distinction is ours, not the user's, and a deploy that reports itself differently depending on the build reads as two products. Internally the code says "worker" for the thing that may or may not be there.

**Config only, no resources.** `site deploy` reads the project config through `readProjectSettings()`, not `readProjectConfig()`: it ships the built output and touches none of the project's resource files, so an invalid one must not fail it. It used to — builder apps carry entity schemas the CLI's `EntitySchema` rejects, and every publish through this lane failed with `SCHEMA_INVALID` before reaching a single asset. Commands that do consume those resources keep using `readProjectConfig()`.

**`base44 deploy [--git-hash <hash>] [--overwrite]`** ships the project's resources and then its site, through this same lane, and publishes what it deployed. Without `--git-hash` it ships the site through the archive upload instead; it takes no `--concurrency`, since the caller uploading at scale is `site deploy`.

The primary automated consumer is the platform's build/deploy sandbox, which runs `base44 site deploy -y --json --git-hash <commit>` with a scoped `apps:deploy` workspace key — so the sandbox and a human at a terminal go through the exact same door.

## The Commit Address, and What Is Left of the Archive Upload

Without `--git-hash`, a **static** build ships its output directory through the legacy tar.gz upload (`deploySite()`), which publishes as it always did — from `base44 deploy` and `site deploy` alike. A **worker** build has no archive form, so there the flag is required (`workerBuildNeedsGitHashError()`); `base44 deploy` checks that before shipping any resource. The archive upload's other caller is the scaffold deploy in `base44 create`, which runs before a new project has any history at all. Those are the whole of what is left on it — everything else is the lane.

With no worker, the output directory becomes the asset manifest (index.html included — it is only ever excluded from uploads), and the create request carries **no `config`**, which the server answers with the `s3` arm. The CLI PUTs each requested file directly to its presigned URL and finalizes with the index.html bytes.

## Testing

`TestAPIServer` mocks: `mockDeploymentCreate` (captures the JSON body in `deploymentCreateRequests`; echoes whatever response shape you pass — `asset_uploads` selects the arm: `{type: "cf", ...}`, `{type: "s3", ...}` or `null`), `mockAssetUpload` (serves a Cloudflare-style `POST /cf-assets/upload` target, captures the Authorization header, `?base64=true` query and multipart fields in `assetUploadRequests`, responds 201 with the completion jwt), `mockPresignedUpload(path)` (serves a presigned-style `PUT /presigned{path}` target, captures body/Content-Type/Authorization in `presignedUploadRequests`), `mockDeploymentFinalize` (captures multipart fields in `finalizeRequests` and query strings in `finalizeQueries`). Fixtures: `tests/fixtures/fullstack-project/` (redirect file + `build/server` worker + `build/client` assets with `.assetsignore`) and `tests/fixtures/with-site/` (static output dir) — specs pass `--git-hash` to take this lane. Unit tests live in `tests/core/site-*.spec.ts`.

## Rules (Deployments-Specific)

- **Never re-derive the asset hash** — always go through `hashAsset()` so the app-id salt stays consistent
- **Asset bytes never pass through the backend** — cf buckets POST directly to Cloudflare authorized by the upload-session jwt (and never through the app client, which would leak app auth); s3 PUTs go directly to the presigned URLs, where the URL itself is the credential and no auth header may be sent
- **Never derive an upload's Content-Type on the s3 arm** — the server signs it into the presigned URL; echo the signed value verbatim
- **Never hand-roll upload retry or backoff** — configure ky's `retry`; both arms share `UPLOAD_RETRY`, and a non-default method (POST) must be named in `methods`
- **Never hand-roll `.assetsignore` matching** — let globby's `ignoreFiles` parse it, and never pass `ignore` alongside it
- **`git_hash` is required** — a build with no commit behind it has no address and could never be published
- **One `createDeployment()` call site** — a worker changes its parameters, never the flow around it; do not fork the code path on "full-stack vs static"
- **Say "site" to the user** — never "full-stack app"; the presence of a worker is not a distinction user-facing copy makes
- **`site deploy` never publishes on its own** — the platform's build step runs it against builder-managed apps, where a publish is both wrong and fatal
- **The archive upload is for static builds deployed without `--git-hash` only** — `base44 create`'s scaffold deploy and `deploy` / `site deploy` without the flag; never add a third caller
