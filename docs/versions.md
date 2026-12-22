# Versions

**Keywords:** versions, publish, runtime secrets, --runtime-secrets, blob_pull, secrets mode, source maps, source_maps, source_map_uploads, .base44/source-maps, deployment, rollback, artifact set, sha256, digest, staged upload, presigned, x-amz-checksum-sha256, stored, already stored, skip upload, dedupe, upload stats, filesUploaded, filesStored, bytesUploaded, bytesStored, durationMs, entities, agents, mcp config, agent skills, email templates, workflows, file buckets, file_buckets, BASE44_FILE_BUCKETS, routes, routes file, TanStack routes, backend functions, backend_bundles, actors, Durable Objects, functions-compiler, shards, raw payloads, provenance, commit, idempotency key, step, BASE44_VERSIONS_API, env gate, build sandbox

A **version** is one immutable thing a build produced — every frontend file, plus the entity, agent and workflow payloads the app declares. A **deployment** is a version made live at an environment. Recording one and serving one are separate acts, which is what makes a rollback a deploy of an older version rather than a second code path.

This lives in `src/core/version/`: `artifacts.ts` (the build-output walk and the raw resource reads), `functions.ts` (compiling the backend functions), `actors.ts` (compiling the actors), `api.ts` (the three HTTP calls), `publish.ts` (orchestration, and the step names behind the shared tagger in `core/errors.ts`), `gate.ts` (the env gate), `schema.ts` (wire types). Two shared pieces live outside it: the private source maps in `src/core/source-maps/` (shared with the deployments lane) and `digestFile`, the sha256 every declared file carries, in `src/core/utils/digest.ts`.

Where to build and what to collect is **not** here — it is `core/project/target.ts`, because nothing it resolves is about a version and `base44 build` needs the same answer without importing this lane.

It is **not** `src/core/site/` — see [Deployments](deployments.md). That lane ships a build to the legacy hosting API and its `deploymentId` names a Cloudflare script; this one records a version on the platform's version plane and its `deploymentId` names a deployment there. A caller that could not tell the two apart would publish by accident, so they are separate commands with separate envelope field names.

## Two hashes, never conflated

`hashAsset` in `core/site/manifest.ts` is the first 32 hex characters of `sha256(utf8(app_id) ‖ bytes)` — a **provider upload identifier**, salted so a tenant can only collide with its own files.

`ArtifactFile.digest` is a **full sha256 over the stored bytes**, streamed so a large file is never read whole. It is durable artifact identity, and the platform signs it into the upload URL. Different purpose, different moment, different value: conflating them produces an asset that uploads fine and never dedupes, or a digest check that fails on a correct file.

## The flow

`createVersion(artifacts, options)` in `api.ts` — three calls, in this order and no other, so nothing is recorded until the bytes are in place:

1. **Declare.** `POST versions` with `assets` (path, size, digest per file), optionally a `site_worker` beside it, the compiled `backend_bundles` and `actors`, plus the raw `entities`, `agents` and `workflows` payloads, the `mcp_config` text, the `agent_skills` texts, the `emails` texts, the `file_buckets` texts (behind their own gate), the app's `routes`, its private `source_maps` when the build left any, and `source_commit`. The response carries a `session_id` and one presigned PUT per declared file, in declared order: the assets, the Worker's modules, one per bundle, then one per actor. Each kind comes after the ones before it, so an app gaining one moves no existing slot. A slot may be marked `stored: true` — see [Files the platform already stores](#files-the-platform-already-stores). Source maps are signed apart, in `source_map_uploads` — see [Private source maps](#private-source-maps).
2. **Upload.** `putPresigned` per file — the same PUT the static deployments lane uses, same ky retry policy. Each PUT sends the server's `Content-Type` **and** its `x-amz-checksum-sha256` verbatim; deriving either locally would 403 on any mapping difference. Uploads are paired with declared files **by position**, not by path: the frontend and the Worker's modules are separate namespaces, so the same name can appear in both and mean two different files. A slot marked `stored` gets no PUT.
   The accepted source maps upload after everything else, at the same concurrency, within a deadline of their own; a map that fails is a warning, not a failed publish. See [Private source maps](#private-source-maps).
3. **Finalize.** `POST versions/{session_id}/finalize`, no body. The set was fixed at declare, so there is nothing left for the caller to change.

The response carries `version_id` and `manifest_hash`, and no flag for "this content already existed" — the hash **is** the identity, so a caller asking whether a rebuild changed anything compares it against the last one. An existing version is not necessarily the one being served, so such a flag would be misleading anyway.

Each of the three responses is parsed through its Zod schema and a mismatch raises `SchemaValidationError` — the house pattern from [Making API calls](api-patterns.md), and the only thing keeping this client aligned with the server. There is no generated type and no shared contract fixture here, the same as every other CLI↔platform surface: a server that renames or retypes a response field fails the publish with an error naming the field, rather than propagating `undefined`. In the other direction the server's request models forbid unknown fields, so a field this client sends that the server no longer accepts is a 422.

What that does **not** catch is a change of meaning behind an unchanged shape. Nothing here does; the lane is small enough that both sides are reviewed together.

`setEnvironmentVersion(environment, versionId, options)` is one `PATCH /environments/{name}` carrying the version id and an idempotency key. The key is what makes a repeat the SAME call rather than a second publish, so the request is retried — bounded, and **only when a key is sent**, including on our own timeout, which says nothing about whether the server committed. Without a key a repeat is a deliberate redeploy and is never retried. **An environment serves one version, so making a version live is editing that pointer — there is no deployment to create.** The `Deployment` record the switch leaves behind is how the plane remembers what it prepared, returned so a caller can correlate a log line.

Nothing else is the caller's to say: the app comes from the credential, and so do the acting principal, the runtime environment variables, every artifact key, the manifest hash and the publication revision. The request models on the server forbid unknown fields, so sending one is an error rather than a silent drop.

## Files the platform already stores

The platform stores each file once per app, under its sha256. Each `uploads` entry and each `source_map_uploads` entry can carry `stored: true`, which means the app already has those bytes. `createVersion` skips the PUT for that slot, and finalize accepts the slot with nothing staged. A stored slot is still signed and still holds its place, so the count check and the order checks run unchanged. Progress (`onDeclared`'s `fileCount`, `onUpload`'s `totalFiles`) counts only the files that actually upload, so a build where nothing changed reports 0.

`stored` is optional, and absent means false. A server from before the field never sends it, so every file uploads, as before. The CLI only reads the field, so it works with either server. The `site deploy` lane's server never sends it.

`createVersion` returns what the upload moved beside the version, as `upload`, and `versions create --json` and `publish --json` print it after their existing fields:

```json
"upload": { "filesUploaded": 3, "filesStored": 140, "bytesUploaded": 81920, "bytesStored": 4194304, "durationMs": 1830 }
```

Each signed slot and each signed source map counts once: in `filesUploaded` if it was PUT and landed, or in `filesStored` if the platform marked it `stored`. A source map that failed, or was dropped at the 60s map deadline, is in neither, and neither is a map the platform left out, since it was never signed. Bytes are the signed `content_length`s. `durationMs` runs from the declare response to the finalize request, map uploads included, so it is the upload phase alone, with declare and finalize excluded.

## An app with a server of its own

`collectSiteWorker(projectRoot)` reads through `resolveFullStackBuild` — the same call `site deploy` makes — which looks for `.wrangler/deploy/config.json`, the redirect file a `@cloudflare/vite-plugin` build leaves behind. No second reader, because a second reader is a second opinion about what the framework built. `publish` and `versions create` both collect through one `collectArtifacts`, for the same reason.

A commit is a static app **or** a full-stack one, never both, and backend functions ride on either. So the two are mutually exclusive on the wire and declaring both is refused:

- **Static** — no `site_worker`, so the platform serves the assets from S3. They must contain `index.html`, because any unmatched path is answered with that one file.
- **Full-stack** — a `site_worker` is named, so the Worker serves them, and they are taken from its own `assets.directory` rather than the project's build output. No entry file is required: its own `not_found_handling` decides. A Worker that answers every path itself declares no assets at all, which is a complete app.

One set, two readings, and the Worker's presence is the whole of the difference — so there is no way to claim both, because there is no second field to claim it in. The **manifest** still has a `static_bundle` field and it is not a description: the platform reads it as *serve this from S3* and hands the prefix straight to the dist service. Which field names the set is the server's to decide from the declaration, not the producer's to state.

`main` is sent as the module set names it, not as the config wrote it. The platform matches the entry against the names it was sent, so a surviving `./` would name a module nothing in the set provides.

`compatibility_date`, `compatibility_flags`, each module's `type` and the whole `serving_config` ride along. They are part of the Worker's **identity** on the platform, not metadata: the same modules under a different compatibility date are a different Worker, and so are the same bytes read as `text` instead of `data`, or served with `run_worker_first` flipped. A version that dropped any of them would record two different Workers as one and could never tell them apart afterwards.

`serving_config` decides what happens to a request BEFORE the Worker runs — whether it runs at all, which asset a path resolves to, what a miss gets. It is named for that rather than for the assets, which are the set of files at the top of the declaration. Its FIELDS are wrangler's own `assets` block, name for name — `html_handling`, `not_found_handling`, `run_worker_first`, `headers`, `redirects` — because that is what the producer read. A block stating none of them is sent as `null`, the same as no block at all: a bare `assets: { directory }` describes the identical Worker, and recording them apart would split one version in two.

**Nothing deploys this yet.** The platform records the Worker on the version and stores its modules, and refuses a full-stack app at admission — so today this proves the transport, not a publish.

## Backend functions are compiled here

`compileBackendBundles` in `functions.ts` reads the project's functions with the same reader `base44 deploy` uses, compiles them with `@base44/functions-compiler` (`compileFunctionShards`), and declares each emitted Worker shard as a bundle: the module's size and digest, the functions it serves — each with its entry file's `source` as written, which no compiled module carries and the platform shows for that function — and what the compiler wrapped them in. The platform stores and deploys the module as it is — it compiles nothing for a version — so the bytes it serves are the bytes this CLI emitted.

The compile inputs are the platform's own: each function is handed over as `cfwBundleInput` builds it, under its project-relative path, so a function that reaches nothing beyond its entry compiles as the flat `main.ts` it always has, and one that imports `../../shared/x.ts` compiles under `base44/functions/<name>/entry.ts`. That `entry` is what the declaration carries.

The shard policy and post-response telemetry are **fixed**, at the platform's production defaults with Worker sharding off: one shard holding every function, halved only when its module is over the 9.5 MB compressed cap, and telemetry off. They are the same for every app, so there is nothing to ask the platform.

The secrets mode is **not** fixed, because it follows the app's plan. A plan with secure secrets needs functions that fetch their secrets at runtime rather than receive them as bindings. `--runtime-secrets` on `publish` and `versions create` compiles them that way. Without it they compile with bindings, as before. The CLI asks the platform nothing: whoever runs the command states the mode, and the platform refuses a declaration whose bundles are in the wrong mode for the app's plan, with a message naming the flag. A mistake therefore fails the publish rather than placing secrets in the wrong form. Actors are unaffected: they carry no app secrets and always compile with bindings.

Each bundle carries a `wrapper` — `secrets` (`binding`, or `blob_pull` for a runtime-secrets build), `post_response_telemetry`, and `static_egress` — copied from the compiler's own `CompiledShard.wrapper` rather than restated here. All three change the emitted bytes, so they describe the module, and the platform deploys it under what they say. `secrets` is `blob_pull` with `--runtime-secrets` and `binding` without, and `compileBackendBundles` refuses a shard whose wrapper names any other mode than the one it asked for. The other two are always `false` and the compiler's `STATIC_EGRESS_ARTIFACT_MARKER`.

Functions are sorted by name before compiling. A single shard compiles in the order it is given and that order is in the bytes, so a filesystem walk's order would mint a new version for unchanged code.

`backend_bundles` is **always** sent — `[]` for an app with none. An absent field is what a CLI that cannot compile functions sends, and the platform refuses it for an app that has them: its version would describe the app without them, and the deploy would remove them. For the same reason one function that fails to compile fails the whole publish, at step `build`, before anything is declared.

Compiled during collection, not by `base44 build`: `--no-build` skips only the site's build command, so the publish exec compiles. The compiler runs no repo code — esbuild bundles the sources and `@deno/loader` resolves dependencies without lifecycle scripts — so this does not widen what runs while the publish key exists.

The compiler is bundled like the rest of the CLI, and imports `esbuild` and `@deno/loader` — the external runtime packages `base44 dev` uses too — only when it compiles. The standalone binary cannot carry those, so from there an app with functions fails with `DEPENDENCY_NOT_FOUND`; an app without functions publishes as before.

## Actors are compiled here too

`compileActors` in `actors.ts` compiles each actor into a module of its own — an actor is a Durable Object Worker, never a shard — with the compiler's single-function `bundle()`. Each is declared with its `name` (the folder's, which is also the Durable Object class), its `entry`, the entry file's `source` as written, the module's `size` and `digest`, and the `static_egress` contract it was compiled for: the compiler's `STATIC_EGRESS_ARTIFACT_MARKER`, because an actor's prelude installs the same static-egress fetch every worker entry does. Actors are sorted by name, and each one's module uploads at `actors/<name>.mjs`, a path the client checks the server signed.

The entry is always `base44/actors/<name>/entry.ts`, an `entry.js` included, and that path is not cosmetic: it is how the compiler knows the entry is an actor. That is why this does not go through `cfwBundleInput`, which flattens an entry that reaches nothing to `main.ts`. The files are the ones the entry reaches among its own folder and the shared modules, keyed at `base44/actors/<name>/` and `base44/shared/` wherever the project keeps them — which is how apper assembles an actor, so `../../shared/x.ts` resolves and a reach into another actor or a function does not.

`actors` is always sent, `[]` for an app with none, for the reason `backend_bundles` is: an absent field is what a CLI from before actors sends, and the platform refuses it (409 `actors_undeclared`) for an app that has them. One actor that fails to compile fails the publish at step `build`. The platform caps a version at 50 actors and the CLI refuses more before compiling any; the standalone binary refuses an app with actors as it does one with functions.

## Private source maps

With `BASE44_PRIVATE_SOURCE_MAPS=1`, `@base44/vite-plugin` writes a build's source maps to `.base44/source-maps/` at the project root — beside the output folder, never inside it, so nothing that does not know about them uploads or serves them — with a `manifest.json`:

```json
{"version": 1, "maps": [{"file": "assets/index-abc.js.map", "bundle": "assets/index-abc.js"}]}
```

`file` is relative to `.base44/source-maps/`, `bundle` to the output folder: forward slashes, no leading `/`. The contract is the platform's (base44-dev/apper#46073).

`collectSourceMaps` in `core/source-maps/collect.ts` reads it during `collectArtifacts`. **No manifest, no field**: the declaration carries no `source_maps` at all, byte for byte what it sent before, because the versions API's request models forbid unknown fields and a platform that predates maps would refuse the version. With one, each map is declared as `{bundle, size, digest}` — the same streamed full sha256 as an asset — and that is the whole of it: a map is addressed by the asset it maps.

Nothing about a map fails a publish. A manifest that is not JSON or not version 1 is skipped whole, with a warning. An entry is skipped on its own, with a warning, when:

- its `file` is absolute, or has a `..`, `.` or empty segment or a backslash;
- its `file` resolves outside `.base44/source-maps/` once every link on the path is resolved (`realpath`, so a linked directory is caught as well as a linked file), or is not a regular file;
- an earlier entry already named its `bundle`;
- the map cannot be read when it is hashed (its permissions, or gone since it was listed).

An entry whose `bundle` is not among the declared assets is skipped too, but those are reported in **one** warning, not one each. The plugin clears `.base44/source-maps/` at the start of every build it runs in, but it runs only with `BASE44_PRIVATE_SOURCE_MAPS=1`, and the folder sits outside the output a build's own clean removes. So a build without the flag leaves the last one's manifest in place. When **no** entry's bundle is in this build, the manifest is read as that leftover: one warning, and no field. What the CLI cannot catch is a leftover map whose bundle has an unhashed name the new build still emits, because nothing ties a map to its bundle's content. An app should gitignore `.base44/source-maps/`, as the plugin's README says.

A manifest this build wrote is always declared, `source_maps: []` when it has no maps or none survived: the plugin writes `{"version": 1, "maps": []}` on purpose, so the platform can tell "no maps" from "mode off". Only no manifest, an unreadable one, or a leftover sends no field. Warnings go through the commands' `log.warn` once the spinner stops, so to stderr under `--json`.

The response's `source_map_uploads` holds one presigned PUT per map the platform accepted — `bundle`, `url`, `content_type`, `content_length`, `checksum_sha256`, sent back verbatim exactly as for `uploads`, and an optional `stored`. They are paired by `bundle`, not by position. A map marked `stored` was accepted, and the platform already has its bytes: it is not uploaded, and it is not counted as left out. A map with no entry was left out by the platform (it names no served file, repeats a bundle, is over the size limit, past the build's allowance, or belongs to a Worker version) and nothing is uploaded for it; how many were left out is one warning, so a later unmapped stack trace has a visible cause. Because this server would refuse a declaration naming a field it predates, a declaration that got no uploads did have its maps refused, so the warning can say so.

The maps upload **after** every file the version needs, through `uploadSourceMaps` in `core/source-maps/upload.ts`. Each PUT has a 30s timeout an attempt (an asset's scales with its size, up to 120s) with the shared retries, a timed-out attempt included, and checks the map's size against the signed `content_length` before reading it. The whole map phase has a 60s deadline: maps still going then are dropped, with one warning, and the version is committed without them. Without it, a degraded pipe could spend minutes on maps and push a sandbox build past its own timeout, which would make a "never fatal" map fail the publish. A PUT that fails after its retries is a warning and is not counted as uploaded in the progress; the platform records that map as omitted.

The maps are **never** assets: any file under `.base44/source-maps/` is dropped from the asset walk before it is counted or hashed, so maps cannot push a build past the file limit. This only matters for an output folder that contains the project root's `.base44/`.

`site deploy --git-hash` declares the same maps through the deployments API — see [Private source maps](deployments.md#private-source-maps). Both lanes share `src/core/source-maps/`: `collectSourceMaps` (given the bundle paths each lane serves), `declaredSourceMap`, `pairSourceMapUploads` (pairing only: it returns the maps to PUT, how many the server already stores, what it left out and what it could not pair, and each lane words its own warnings; the deployments server never sends `stored`, so on `site deploy` every signed map is put) and `uploadSourceMaps` (the deadline-bound PUTs, which warn rather than throw). What a lane sends for no manifest or an empty one is that lane's rule, decided where it builds its request; the shared code has no opinion.

Known gaps, in both lanes: a leftover manifest is caught only when none of its bundles are in the new build, so a map for a stably named file (`sw.js`) from an earlier build can be declared against the new one; and the `.base44/source-maps/` exclusion is a path comparison, so an output folder reached through a symlink into the project root is not caught.

## Why the digest is signed into the URL

The platform pins content type, content length **and** sha256 into each presigned PUT, so S3 itself rejects a body that does not hash to the declared digest. The URL is permission to write exactly one payload, once — which is what lets the server commit those bytes with a server-side copy instead of reading them back to re-hash. A frontend of any size is recorded without its bytes passing through a worker.

The practical consequence for this CLI: **send the checksum the server gave you, unchanged.** `PresignedAssetUpload.checksumSha256` is optional because the legacy static lane's URLs pin only type and length.

## Resources go up raw

`collectResources` reads `entities/` and `agents/` with `readJsonFile` and sends the parsed payloads untouched, keyed by the file's path with the schema extension stripped — `entities/Todo.jsonc` → `Todo`, `agents/support/triage.jsonc` → `support/triage`. That is the same name the platform derives from the same file.

`mcp/config.json` goes up as **text**, `mcp_config`, exactly as written, and `""` when the app has none. Not through `readJsonFile`: the platform parses that file as strict JSON, and a JSON5 parse here would accept a comment the platform reads as no config. It is always sent, for the reason `backend_bundles` is: an absent field says this producer does not describe the file.

Each `agent-skills/<name>.md` goes up as **text** too, in `agent_skills`, keyed by skill name and `{}` when the app has none. The platform parses the frontmatter and body; only the folder's own `*.md` files are skills. Always sent, for the same reason.

Each `emails/<Name>.html` goes up as **text** in `emails`, keyed by its name without `.html`, and `{}` when the app has none. The platform compiles MJML and bounds the size; this CLI does neither. Only the folder's own `*.html` files are templates, and the folder is fixed: it is the one the platform reads. Always sent, for the same reason.

Each workflow file goes up parsed and otherwise as written, in `workflows`, keyed by its file name without `.jsonc`: `workflows/daily-digest.jsonc` is `daily-digest`. The CLI reads the directory the way the platform does, which differs from entities and agents in three rules: **only `.jsonc`** (a `.json` file there is an ordinary file), **only the directory's own files** (a nested file is not a workflow), and **dot-files count** (`.draft.jsonc` is the workflow `.draft`). A file that does not parse fails the publish, naming the file; the platform validates the rest and refuses a version with an invalid workflow before any upload. `workflows` is always sent, `{}` for an app with none, for the reason `backend_bundles` is: an absent field is what a CLI from before workflows sends, and the platform refuses it for an app whose main environment runs workflows. The directory is `workflowsDir` in `config.jsonc`, default `workflows`.

With `BASE44_FILE_BUCKETS=1` or `true`, both `base44 versions create` and `base44 publish` declare `file_buckets`. Each value is the exact text of `base44/file-buckets/<Name>.jsonc` keyed by `<Name>`, including comments and blank files. The platform validates the files at declaration. An enabled build with no buckets sends `{}`.

The switch is independent of `BASE44_VERSIONS_API`. By default `collectArtifacts` skips [bucket files](resources.md#file-buckets) and omits `file_buckets` entirely.

`routes` describes the app's routes, in its router's order (a tie between two matching routes goes to the first): each page's URL `path` (`:name` for a parameter), its `name`, its `file`, whether it is proven to render behind a login (`requires_auth`), how it loads its record (`binding`: the `entity`, the `param` that selects it, the `field` that param matches, and any `extra_params`), and any fixed `segment_values`; which page is `home`; and the entity scans, `entity_pages` and `entity_free_paths`, absent when not scanned. `collectRoutes` (`core/version/routes.ts`) takes it from `--routes-file` when one is named, validated against that same shape and declared as written. Otherwise it reads the pages from the names of the files under `src/routes/`, by TanStack Router's file conventions, and only when the build left a `src/routeTree.gen.ts`, which the router writes for file routes alone: home is the `/` page, else the first by path, and a route whose file declares `server` handlers and no `component` is an endpoint, not a page. Any other app sends no `routes`: its routes are code, and nothing here runs it. The names and their order follow the platform's own reading of the same files, which keys the app's SEO settings by them.

Deliberately **not** `entityResource.readAll` / `agentResource.readAll`. The platform's own extractor and validation are authoritative, and this CLI's stricter entity schema refuses real Builder apps — which is exactly why `site deploy` reads no resources at all. Re-introducing the strict parse here would reproduce that block.

## One commit, and it is provenance rather than identity

`resolveProvenanceCommit(projectRoot, explicit?)` in `core/site/git-hash.ts` returns `undefined` rather than failing when there is no checkout. A version is identified by its **content**; the commit is recorded beside it and never hashed, so a build outside a git checkout is still a complete version.

That is the whole difference from `resolveGitHash`, whose caller addresses a deployment *by* the hash and therefore cannot go without one.

One commit, not two: an app's frontend and backend are the same app at the same source, so a version records a single `source_commit`.

## A Builder repo carries no CLI config

`resolveBuildTarget(projectRoot, overrides)` in `core/project/target.ts` fills in `npm run build` and `dist` for whatever the config lacks — the whole file, its `site` block, or a field in it — and **writes nothing**. The python driver it replaces used to overwrite `base44/config.jsonc` with a minimal config before building, destroying any checked-in configuration — and, for a full-stack app, its build command.

A config that is present wins, field by field. See [Config fallback](resources.md#config-fallback) for how a missing or invalid one is read.

## Which step failed

A publish is three steps and they fail differently: a user's build failing, an artifact set the platform refused, and a lost publication race are three incidents with three responses. `tagStep(step, run)` attaches the step to the error through a non-enumerable symbol — the original error type, message, status code and request id all survive — and `Base44Command` writes it into the `--json` error envelope as `step`.

A callback that throws synchronously is tagged too; `run().catch(...)` would let that one escape untagged.

## Commands

**`base44 publish [--no-build] [--output-dir <dir>] [--target <name>] [--git-hash <hash>] [--concurrency <n>]`** — build, record a version, serve it. Under `--json`, stdout is a single `{environment, versionId, manifestHash, deploymentId}` document.

**`base44 versions create`** — record built output without serving it. A version can sit unpublished for as long as it likes.

**`base44 versions deploy <version-id> [--target <name>]`** — point an environment at a recorded version: no checkout, no build, no upload. Passing an older id is how a rollback is done.

`base44 build` is not part of this group and is not gated, but the lane depends on two things about it: it needs **no credential** (the publish sandbox builds before minting a key that can deploy), and it resolves its config through `resolveBuildTarget` (a Builder repo has none). What it builds and what it prints are unchanged.

The group is plural to match `agents`, `entities`, `functions`, `secrets` and `workflows` — and because `base44 version` shadowed `base44 --version` two lines above it in `--help`.

## Upload concurrency

`DEFAULT_VERSION_UPLOAD_CONCURRENCY` is 8, `MAX_VERSION_UPLOAD_CONCURRENCY` is 16. Measured on the build sandbox's pipe: at 3, a 25 500-asset app moved 27 assets/s (~109 ms per PUT, 23 KiB mean — latency-bound) and needed ~930 s of the ~450 s a build leaves, so it was SIGKILLed mid-upload every time. 8 is the rate the python driver it replaced already sustained to the same bucket; 16 failed a degraded pipe on 2026-07-02.

## What one declaration may cost

`MAX_FILE_COUNT` is 50 000, matching the server. It is a cost bound, not a guess
about app size: the platform signs one presigned URL per declared file — measured
at ~108 µs of blocking crypto each — and holds the whole declared set in Redis
until the version finalizes. At the ceiling that is ~5.4 s and ~7 MB for a single
request, which is why declaring is rate-limited far more tightly than finalizing
or deploying.

The largest frontend ever measured through the build sandbox is 25 500 assets, so
the ceiling is roughly 2x a real worst case. Raising it on one side alone only
earns a rejection after the walk.

## The env gate

The whole lane is one env var. (One field inside it has a gate of its own, `BASE44_FILE_BUCKETS`; see [Resources go up raw](#resources-go-up-raw).) With `BASE44_VERSIONS_API=1` (or `true`; internal gate, not user-facing yet) `base44 publish` and the `versions` group are registered; without it they are **not registered at all**, so they are absent from `--help` and typing one is an unknown command. `versionsApiEnabled()` in `core/version/gate.ts` is read in exactly one place: the registration in `program.ts`.

Deliberately **not** `BASE44_DEPLOYMENTS_API`. That one selects the legacy deployments transport for `site deploy`, and the build sandbox already sets it for that arm; one var switching both lanes would make them impossible to roll out apart.

## The automated consumer

The platform's build sandbox runs the lane in two execs and builds once:

```
base44 build --json                         # no credential in the environment
base44 publish --no-build --json \          # the key exists only for this one
  --git-hash <commit> --concurrency 8
```

Two execs because the key now carries publish authority and the build is code the repo controls, so the key is minted only after the build finishes and revoked on the way out. `--no-build` is what keeps it one build rather than two.

`versions create --json` takes the place of `publish` when the platform deploys the version itself. The build sandbox reads the last JSON document on stdout for `versionId` and `manifestHash`, and `upload` for the upload's own counts and time — see [Files the platform already stores](#files-the-platform-already-stores).
