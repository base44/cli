import { chmod, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { execa } from "execa";
import { beforeEach, describe, expect, it } from "vitest";
import { setupCLITests } from "./testkit/index.js";

const APP_ID = "import-app";
const ROUTE = `/api/apps/${APP_ID}/imported/session-imports`;
const TOKEN = "b44imp_secret-key";

const SUCCESS = {
  branch_id: "b1",
  branch_name: "add-coupon-codes",
  source: "claude_code",
  turn_count: 14,
  branch_url: `/apps/${APP_ID}/editor/preview?branch=add-coupon-codes`,
  continued: false,
  source_ref: "main",
};

const claudeLines = (cwd: string, text: string) =>
  `${[
    { type: "user", cwd, message: { role: "user", content: text } },
    {
      type: "assistant",
      cwd,
      message: { role: "assistant", content: [{ type: "text", text: "Sure" }] },
    },
  ]
    .map((line) => JSON.stringify(line))
    .join("\n")}\n`;

const codexMessage = (text: string) =>
  `${JSON.stringify({
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text }],
    },
  })}\n`;

interface Upload {
  authorization?: string;
  idempotencyKey?: string;
  body: string;
  raw?: Buffer;
}

describe("sessions import command", () => {
  const t = setupCLITests();
  let uploads: Upload[];

  const home = () => t.getTempDir();

  async function plant(relativePath: string, content: string) {
    const path = join(home(), relativePath);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, content);
    return path;
  }

  function mockUpload(status = 200, body: unknown = SUCCESS) {
    t.api.mockRoute("POST", ROUTE, (req, res) => {
      uploads.push({
        authorization: req.headers.authorization,
        idempotencyKey: req.headers["idempotency-key"] as string | undefined,
        body: (req.body as Buffer).toString("utf8"),
        raw: req.body as Buffer,
      });
      res.status(status).json(body);
    });
  }

  beforeEach(() => {
    uploads = [];
    // execa inherits the developer's env, which may itself be a Claude Code session.
    t.givenEnv({
      CLAUDE_CODE_SESSION_ID: "",
      CLAUDE_CODE_REMOTE: "",
      CLAUDE_CONFIG_DIR: "",
      CODEX_HOME: "",
      CODEX_THREAD_ID: "",
    });
  });

  it("imports the current Claude Code session with an import key, without a login", async () => {
    await plant(
      ".claude/projects/-some-folder/abc-123.jsonl",
      claudeLines("/some/folder", "Add coupon codes"),
    );
    await plant(
      ".claude/projects/-other/zzz.jsonl",
      claudeLines("/other", "Not this one"),
    );
    t.givenEnv({ CLAUDE_CODE_SESSION_ID: "abc-123" });
    mockUpload();

    const result = await t.run(
      "sessions",
      "import",
      "--current",
      "--app-id",
      APP_ID,
      "--token",
      TOKEN,
    );

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain(
      'Imported 14 messages from Claude Code into branch "add-coupon-codes"',
    );
    t.expectResult(result).toContain(
      `/apps/${APP_ID}/editor/preview?branch=add-coupon-codes`,
    );
    t.expectResult(result).toContain("This uploads the full conversation");
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(uploads[0]?.body).toContain("Add coupon codes");
    expect(uploads[0]?.body).not.toContain("Not this one");
    expect(`${result.stdout}${result.stderr}`).not.toContain(TOKEN);
  });

  it("imports the newest Codex session recorded in this folder", async () => {
    const meta = (cwd: string) =>
      `${JSON.stringify({ type: "session_meta", payload: { cwd } })}\n`;
    await plant(
      ".codex/sessions/2026/10/20/rollout-old.jsonl",
      `${meta(home())}${codexMessage("older")}`,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    await plant(
      ".codex/sessions/2026/10/21/rollout-new.jsonl",
      `${meta(home())}${codexMessage("newest")}`,
    );
    await plant(
      ".codex/sessions/2026/10/22/rollout-elsewhere.jsonl",
      `${meta("/elsewhere")}${codexMessage("other folder")}`,
    );
    mockUpload(200, { ...SUCCESS, source: "codex" });

    const result = await t.run(
      "sessions",
      "import",
      "--current",
      "--app-id",
      APP_ID,
      "--token",
      TOKEN,
    );

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("from Codex");
    expect(uploads[0]?.body).toContain("newest");
  });

  it("imports the Codex session named by CODEX_THREAD_ID", async () => {
    await plant(
      ".codex/sessions/2026/10/25/rollout-2026-10-25T15-41-21-thread-a.jsonl",
      codexMessage("this thread"),
    );
    await plant(
      ".codex/sessions/2026/10/25/rollout-2026-10-25T15-42-00-thread-b.jsonl",
      codexMessage("other thread"),
    );
    t.givenEnv({ CODEX_THREAD_ID: "thread-a" });
    mockUpload(200, { ...SUCCESS, source: "codex" });

    const result = await t.run(
      "sessions",
      "import",
      "--current",
      "--app-id",
      APP_ID,
      "--token",
      TOKEN,
    );

    t.expectResult(result).toSucceed();
    expect(uploads[0]?.body).toContain("this thread");
  });

  it("explains how to proceed when there is no current session", async () => {
    const result = await t.run(
      "sessions",
      "import",
      "--current",
      "--app-id",
      APP_ID,
    );

    t.expectResult(result).toFail();
    t.expectResult(result).toContain(
      "Couldn't find the current session. Run this from inside Claude Code or Codex, or pass --file <path>.",
    );
    expect(uploads).toHaveLength(0);
  });

  it("returns the import as JSON with the full link", async () => {
    const file = await plant("s.jsonl", claudeLines("/x", "hi"));
    mockUpload();

    const result = await t.run(
      "sessions",
      "import",
      "--file",
      file,
      "--app-id",
      APP_ID,
      "--token",
      TOKEN,
      "--json",
    );

    t.expectResult(result).toSucceed();
    expect(JSON.parse(result.stdout)).toMatchObject({
      branchName: "add-coupon-codes",
      turnCount: 14,
      source: "claude_code",
      url: expect.stringMatching(
        new RegExp(`/apps/${APP_ID}/editor/preview\\?branch=add-coupon-codes$`),
      ),
    });
    expect(uploads[0]?.body).not.toContain('name="artifact_manifest"');
  });

  it("tells a reused key to copy a new prompt, and leaves the stored login alone", async () => {
    await t.givenLoggedIn({ email: "me@example.com", name: "Me" });
    const authBefore = await t.readAuthFile();
    const file = await plant("s.jsonl", claudeLines("/x", "hi"));
    mockUpload(401, {
      detail: "This import key is invalid, expired or already used.",
    });

    const result = await t.run(
      "sessions",
      "import",
      "--file",
      file,
      "--app-id",
      APP_ID,
      "--token",
      TOKEN,
      "--json",
    );

    t.expectResult(result).toFail();
    const envelope = JSON.parse(result.stdout);
    expect(envelope.error).toBe(
      "This import key expired or was already used. In Base Code, open Import session and copy a new prompt.",
    );
    expect(envelope.hints).toBeUndefined();
    expect(uploads).toHaveLength(1);
    expect(await t.readAuthFile()).toEqual(authBefore);
  });

  it.each([
    [403, "forbidden", "You don't have edit access to this app"],
    [404, "not_found", "Session import isn't available for this app."],
    [
      422,
      "unsupported_file",
      "That file isn't a Claude Code or Codex session.",
    ],
    [
      422,
      "repository_mismatch",
      "This session is from a different repository than the app.",
    ],
    [429, "rate_limited", "Too many imports. Wait a minute and try again."],
    [
      409,
      "idempotency_key_in_use",
      "An import of this session is still running. Wait a moment and try again.",
    ],
    [
      409,
      "repository_not_connected",
      "Connect this app to its GitHub repository in Base Code first.",
    ],
    [
      409,
      "branch_busy",
      "The session's branch is still working in Base Code. Wait for it to finish, then import again.",
    ],
    [
      409,
      "session_has_import",
      "This Base Code session already has an imported session. Import this one into a new session instead.",
    ],
  ])("maps HTTP %i %s to a plain message", async (status, code, message) => {
    const file = await plant("s.jsonl", claudeLines("/x", "hi"));
    mockUpload(status, { error: { code, message: "server words" } });

    const result = await t.run(
      "sessions",
      "import",
      "--file",
      file,
      "--app-id",
      APP_ID,
      "--token",
      TOKEN,
    );

    t.expectResult(result).toFail();
    t.expectResult(result).toContain(message);
  });

  it("names the branch that isn't on GitHub", async () => {
    const file = await plant("s.jsonl", claudeLines("/x", "hi"));
    mockUpload(422, {
      error: { code: "branch_not_on_github", details: { branch_name: "web" } },
    });

    const result = await t.run(
      "sessions",
      "import",
      "--file",
      file,
      "--app-id",
      APP_ID,
      "--token",
      TOKEN,
      "--branch",
      "web",
    );

    t.expectResult(result).toFail();
    t.expectResult(result).toContain(
      "Branch 'web' isn't on GitHub. Push it, or leave it out, and run the import again.",
    );
  });

  describe("retries", () => {
    const UNAVAILABLE = {
      error: {
        code: "authority_unavailable",
        message:
          "GitHub could not confirm repository access. Retry the import.",
      },
    };

    /** Answers each upload with the next response; the last one repeats. */
    function mockUploads(
      ...responses: { status: number; body: unknown; retryAfter?: string }[]
    ) {
      t.api.mockRoute("POST", ROUTE, (req, res) => {
        uploads.push({
          authorization: req.headers.authorization,
          idempotencyKey: req.headers["idempotency-key"] as string | undefined,
          body: (req.body as Buffer).toString("utf8"),
        });
        const next = responses[Math.min(uploads.length, responses.length) - 1];
        if (next?.retryAfter) res.set("Retry-After", next.retryAfter);
        res.status(next?.status ?? 500).json(next?.body);
      });
    }

    it("retries a 503 authority_unavailable with the same keys and body", async () => {
      const file = await plant("s.jsonl", claudeLines("/x", "hi"));
      mockUploads(
        { status: 503, body: UNAVAILABLE, retryAfter: "42" },
        { status: 200, body: SUCCESS },
      );

      const result = await importFile(file);

      t.expectResult(result).toSucceed();
      t.expectResult(result).toContain(
        "GitHub is rate-limiting access checks. Retrying in 42s (attempt 2 of 4)",
      );
      expect(uploads).toHaveLength(2);
      const [first, second] = uploads;
      expect(second?.authorization).toBe(`Bearer ${TOKEN}`);
      expect(second?.idempotencyKey).toBe(first?.idempotencyKey);
      // Multipart boundaries differ per request; the session itself must not.
      expect(second?.body).toContain("hi");
      expect(second?.body.length).toBe(first?.body.length);
    });

    it("waits 60s when Retry-After is missing", async () => {
      const file = await plant("s.jsonl", claudeLines("/x", "hi"));
      mockUploads(
        { status: 429, body: { error: { code: "rate_limited" } } },
        { status: 200, body: SUCCESS },
      );

      const result = await importFile(file);

      t.expectResult(result).toSucceed();
      t.expectResult(result).toContain("Retrying in 60s (attempt 2 of 4)");
    });

    it("gives up after 3 retries with the server's message", async () => {
      const file = await plant("s.jsonl", claudeLines("/x", "hi"));
      mockUploads({ status: 503, body: UNAVAILABLE, retryAfter: "60" });

      const result = await importFile(file);

      t.expectResult(result).toFail();
      t.expectResult(result).toContain(
        "GitHub could not confirm repository access. Retry the import.",
      );
      expect(uploads).toHaveLength(4);
    });

    it("stops before the import key would expire", async () => {
      const file = await plant("s.jsonl", claudeLines("/x", "hi"));
      mockUploads({ status: 503, body: UNAVAILABLE, retryAfter: "400" });

      const result = await importFile(file);

      t.expectResult(result).toFail();
      expect(uploads).toHaveLength(2);
    });

    it.each([
      [422, { error: { code: "unsupported_file" } }],
      [503, { error: { code: "maintenance" } }],
    ])("doesn't retry a %i", async (status, body) => {
      const file = await plant("s.jsonl", claudeLines("/x", "hi"));
      mockUploads({ status, body, retryAfter: "1" });

      t.expectResult(await importFile(file)).toFail();
      expect(uploads).toHaveLength(1);
    });
  });

  it("links to the existing branch when Base Code already has one", async () => {
    const file = await plant("s.jsonl", claudeLines("/x", "hi"));
    mockUpload(409, {
      error: {
        code: "branch_exists",
        message: "Base Code already has a branch for feature/x.",
        details: {
          branch_name: "feature/x",
          branch_url: `/apps/${APP_ID}/editor/preview?branch=feature%2Fx`,
        },
      },
    });

    const result = await t.run(
      "sessions",
      "import",
      "--file",
      file,
      "--app-id",
      APP_ID,
      "--token",
      TOKEN,
    );

    t.expectResult(result).toFail();
    t.expectResult(result).toContain(
      "Base Code already has feature/x. Open it: http",
    );
    t.expectResult(result).toContain(
      `/apps/${APP_ID}/editor/preview?branch=feature%2Fx`,
    );
  });

  it("says it continued on the session's branch when Base Code adopted it", async () => {
    const file = await plant("s.jsonl", claudeLines("/x", "hi"));
    mockUpload(200, {
      ...SUCCESS,
      branch_name: "feature/x",
      continued: true,
      source_ref: "feature/x",
    });

    const result = await t.run(
      "sessions",
      "import",
      "--file",
      file,
      "--app-id",
      APP_ID,
      "--token",
      TOKEN,
    );

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain(
      'Imported 14 messages from Claude Code. Continued on "feature/x".',
    );
  });

  it.each([
    [3, 'Added 3 new messages from Claude Code to "feature/x".'],
    [0, 'Nothing new to import. "feature/x" already has every message.'],
  ])("reports a re-import that added %i messages", async (turnCount, message) => {
    const file = await plant("s.jsonl", claudeLines("/x", "hi"));
    mockUpload(200, {
      ...SUCCESS,
      branch_name: "feature/x",
      continued: true,
      reimported: true,
      turn_count: turnCount,
    });

    const result = await t.run(
      "sessions",
      "import",
      "--file",
      file,
      "--app-id",
      APP_ID,
      "--token",
      TOKEN,
    );

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain(message);
  });

  it("explains that Codex cloud sessions can't be imported", async () => {
    // Codex cloud sets the thread id but writes no rollout file.
    t.givenEnv({ CODEX_THREAD_ID: "cloud-thread" });

    const result = await t.run(
      "sessions",
      "import",
      "--current",
      "--app-id",
      APP_ID,
    );

    t.expectResult(result).toFail();
    t.expectResult(result).toContain(
      "Codex cloud sessions can't be imported yet. Run this from the Codex app or CLI on your computer.",
    );
    expect(uploads).toHaveLength(0);
  });

  it("sends a fresh Idempotency-Key on each run", async () => {
    const file = await plant("s.jsonl", claudeLines("/x", "hi"));
    mockUpload();
    const args = ["sessions", "import", "--file", file, "--app-id", APP_ID];

    await t.run(...args, "--token", TOKEN);
    await t.givenLoggedIn({ email: "me@example.com", name: "Me" });
    await t.run(...args);

    const [first, second] = uploads.map((upload) => upload.idempotencyKey);
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(second).toMatch(/^[0-9a-f-]{36}$/);
    expect(first).not.toBe(second);
  });

  it("uses the stored login when no key is given", async () => {
    await t.givenLoggedIn({ email: "me@example.com", name: "Me" });
    const file = await plant("s.jsonl", claudeLines("/x", "hi"));
    mockUpload();

    const result = await t.run(
      "sessions",
      "import",
      "--file",
      file,
      "--app-id",
      APP_ID,
    );

    t.expectResult(result).toSucceed();
    expect(uploads[0]?.authorization).toMatch(/^Bearer /);
    expect(uploads[0]?.authorization).not.toBe(`Bearer ${TOKEN}`);
  });

  const importFile = (file: string) =>
    t.run(
      "sessions",
      "import",
      "--file",
      file,
      "--app-id",
      APP_ID,
      "--token",
      TOKEN,
    );

  it("sends only what Base Code imports, gzipped once it's over 50 MB", async () => {
    const typed = "Add coupon codes ".repeat(4 * 1024 * 1024);
    const file = await plant(
      "big.jsonl",
      [
        { type: "user", message: { role: "user", content: typed } },
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "private reasoning" },
              { type: "text", text: "Done" },
            ],
          },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
    );
    mockUpload();

    t.expectResult(await importFile(file)).toSucceed();

    const raw = uploads[0]?.raw as Buffer;
    const boundary = raw.subarray(0, raw.indexOf("\r\n"));
    const start = raw.indexOf(Buffer.from([0x1f, 0x8b]));
    const session = gunzipSync(
      raw.subarray(start, raw.indexOf(boundary, start) - 2),
    ).toString("utf8");
    expect(raw.length).toBeLessThan(1024 * 1024);
    expect(session).toContain(typed);
    expect(session).toContain("Done");
    expect(session).not.toContain("private reasoning");
  });

  it("uploads pasted images but not the ones the agent's tools produced", async () => {
    const image = (data: string) => ({
      type: "image",
      source: { type: "base64", media_type: "image/png", data },
    });
    const file = await plant(
      "pasted.jsonl",
      [
        {
          type: "user",
          message: {
            role: "user",
            content: [{ type: "text", text: "Fix this" }, image("UEFTVEVE")],
          },
        },
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "t1",
                name: "Read",
                input: { file_path: "/a.png" },
              },
            ],
          },
        },
        {
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "t1",
                content: [image("VE9PTA==")],
              },
            ],
          },
          toolUseResult: { type: "image", file: { base64: "VE9PTA==" } },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
    );
    mockUpload();

    t.expectResult(await importFile(file)).toSucceed();

    expect(uploads[0]?.body).toContain("UEFTVEVE");
    expect(uploads[0]?.body).not.toContain("tool_result");
    expect(uploads[0]?.body).not.toContain("VE9PTA==");
  });

  it("adds an image attached as a file path once the agent opened it", async () => {
    const opened = await plant("attachments/shot.png", "opened-image");
    const mentioned = await plant("attachments/other.png", "mentioned-only");
    const message = (role: string, text: string) => ({
      type: "response_item",
      payload: {
        type: "message",
        role,
        content: [
          { type: role === "user" ? "input_text" : "output_text", text },
        ],
      },
    });
    const file = await plant(
      "rollout-attached.jsonl",
      [
        { type: "session_meta", payload: { cwd: "/repo" } },
        message(
          "user",
          `What's in this image?\n\n# Attached files\n\n- ${opened}\n- ${mentioned}`,
        ),
        {
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            name: "exec",
            input: `tools.view_image({path:"${opened}"})`,
          },
        },
        message("assistant", "A screenshot."),
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
    );
    mockUpload();

    t.expectResult(await importFile(file)).toSucceed();

    const base64 = (text: string) => Buffer.from(text).toString("base64");
    expect(uploads[0]?.body).toContain(
      `"image_url":"data:image/png;base64,${base64("opened-image")}"`,
    );
    expect(uploads[0]?.body).not.toContain(base64("mentioned-only"));
  });

  describe("artifacts", () => {
    const lines = (entries: unknown[]) =>
      entries.map((entry) => JSON.stringify(entry)).join("\n");
    const assistant = (...content: unknown[]) => ({
      type: "assistant",
      cwd: "/repo",
      message: { role: "assistant", content },
    });
    const toolUse = (id: string, name: string, input: unknown) => ({
      type: "tool_use",
      id,
      name,
      input,
    });
    const publish = (id: string, file_path: string, extra = {}) =>
      toolUse(id, "Artifact", {
        file_path,
        description: "The checkout redesign.",
        icon: "design",
        ...extra,
      });
    const user = {
      type: "user",
      cwd: "/repo",
      message: { role: "user", content: "Design the checkout page" },
    };

    it("sends a published file with its images inlined, and reports the counts", async () => {
      const page = await plant(
        "scratchpad/checkout.html",
        '<h1>Checkout</h1><img src="hero.png"><img src="gone.png">',
      );
      const hero = await plant("scratchpad/hero.png", "hero-bytes");
      const file = await plant(
        "s.jsonl",
        lines([
          user,
          assistant(
            toolUse("toolu_01Q", "Artifact", { action: "quickstart" }),
            publish("toolu_01A", page, {
              files: { "hero.png": hero, "gone.png": `${hero}.deleted` },
            }),
          ),
        ]),
      );
      mockUpload(200, { ...SUCCESS, imported_artifacts: 1 });

      const result = await t.run(
        "sessions",
        "import",
        "--file",
        file,
        "--app-id",
        APP_ID,
        "--token",
        TOKEN,
        "--json",
      );

      t.expectResult(result).toSucceed();
      expect(result.stderr).toContain("Sending 1 artifact: checkout.html");
      expect(result.stderr).toContain(
        "Not sending gone.png: this image in checkout.html isn't on disk anymore.",
      );
      const body = uploads[0]?.body ?? "";
      expect(body).toContain('name="artifacts"; filename="checkout.html"');
      expect(body).toContain(
        `<img src="data:image/png;base64,${Buffer.from("hero-bytes").toString("base64")}">`,
      );
      expect(body).toContain(
        '[{"tool_use_id":"toolu_01A","file_name":"checkout.html"}]',
      );
      expect(JSON.parse(result.stdout)).toMatchObject({
        importedArtifacts: 1,
        skippedArtifacts: 0,
        sentArtifacts: ["checkout.html"],
        unsentArtifacts: [
          {
            fileName: "gone.png",
            reason: "this image in checkout.html isn't on disk anymore",
          },
        ],
      });
    });

    it("falls back to the last Write of a deleted file, but not to one edited after", async () => {
      const written = join(home(), "gone/pricing.html");
      const edited = join(home(), "gone/plan.html");
      const file = await plant(
        "s.jsonl",
        lines([
          user,
          assistant(
            toolUse("w1", "Write", { file_path: written, content: "old" }),
            toolUse("w2", "Write", {
              file_path: written,
              content: "<p>v2</p>",
            }),
            toolUse("w3", "Write", { file_path: edited, content: "draft" }),
            toolUse("e1", "Edit", {
              file_path: edited,
              old_string: "draft",
              new_string: "final",
            }),
            publish("toolu_pricing", written),
            publish("toolu_plan", edited),
          ),
        ]),
      );
      mockUpload();

      const result = await importFile(file);

      t.expectResult(result).toSucceed();
      t.expectResult(result).toContain(
        "Not sending plan.html: the file isn't on disk anymore.",
      );
      const body = uploads[0]?.body ?? "";
      expect(body).toContain("<p>v2</p>");
      expect(body).not.toContain('filename="plan.html"');
      expect(body).toContain(
        '[{"tool_use_id":"toolu_pricing","file_name":"pricing.html"}]',
      );
    });

    it("sends a file the Codex app opened, once, with the last call's id", async () => {
      const page = await plant(
        ".codex/visualizations/2026/10/30/thread-a/mcp-connections/index.html",
        "<h1>MCP connections</h1>",
      );
      const exec = (call_id: string, input: string) => ({
        type: "response_item",
        payload: { type: "custom_tool_call", name: "exec", call_id, input },
      });
      const file = await plant(
        "rollout-artifacts.jsonl",
        lines([
          { type: "session_meta", payload: { cwd: "/repo" } },
          exec(
            "call_1",
            `text(await tools.mcp__codex_app__open_in_codex({target:{type:"file",path:${JSON.stringify(page)}}}));`,
          ),
          exec(
            "call_2",
            `text(await tools.mcp__codex_app__open_in_codex({ "target": { "path": ${JSON.stringify(page)}, "type": "file" } }));`,
          ),
          exec(
            "call_3",
            `text(await tools.mcp__codex_app__open_in_codex({target:{type:"browser",url:"http://localhost:3000"}}));`,
          ),
        ]),
      );
      mockUpload(200, { ...SUCCESS, source: "codex" });

      t.expectResult(await importFile(file)).toSucceed();

      const body = uploads[0]?.body ?? "";
      expect(body).toContain("<h1>MCP connections</h1>");
      expect(body).toContain(
        '[{"tool_use_id":"call_2","file_name":"index.html"}]',
      );
    });
  });

  it("rejects a claude.ai 'Copy link' address", async () => {
    const result = await t.run(
      "sessions",
      "import",
      "https://claude.ai/code/cshk_abc123",
      "--app-id",
      APP_ID,
      "--token",
      TOKEN,
    );

    t.expectResult(result).toFail();
    t.expectResult(result).toContain(
      "That isn't a claude.ai session address. Copy it from your browser's address bar",
    );
  });

  describe("git state of the checkout", () => {
    const git = (...args: string[]) =>
      execa(
        "git",
        [
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@t",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd: home() },
      );
    const SOURCE_BRANCH = /name="source_branch"\r\n\r\nfeature\r\n/;

    /** HOME is the checkout; ignoring everything keeps the planted sessions out of git status. */
    async function givenPushedBranch() {
      await git("init", "--quiet", "--bare", "origin.git");
      await git("init", "--quiet", "-b", "feature");
      await writeFile(join(home(), ".gitignore"), "*\n");
      await git("commit", "--quiet", "--allow-empty", "-m", "init");
      await git("remote", "add", "origin", join(home(), "origin.git"));
      await git("push", "--quiet", "-u", "origin", "feature");
    }

    async function runCurrent(...extra: string[]) {
      await plant(
        ".claude/projects/-f/abc-123.jsonl",
        claudeLines("/f", "Add coupon codes"),
      );
      t.givenEnv({ CLAUDE_CODE_SESSION_ID: "abc-123" });
      return t.run(
        "sessions",
        "import",
        "--current",
        "--app-id",
        APP_ID,
        "--token",
        TOKEN,
        ...extra,
      );
    }

    it("sends the pushed branch to start from", async () => {
      await givenPushedBranch();
      mockUpload();

      const result = await runCurrent();

      t.expectResult(result).toSucceed();
      expect(uploads[0]?.body).toMatch(SOURCE_BRANCH);
      t.expectResult(result).toNotContain("local changes aren't included");
    });

    it("imports unpushed work, and still accepts --skip-push-check", async () => {
      await givenPushedBranch();
      await git("commit", "--quiet", "--allow-empty", "-m", "local");
      await writeFile(join(home(), "dirty.txt"), "x");
      await git("add", "-f", "dirty.txt");
      mockUpload();

      const result = await runCurrent("--skip-push-check");

      t.expectResult(result).toSucceed();
      expect(uploads[0]?.body).toMatch(SOURCE_BRANCH);
    });

    it("sends each --branch as a branches field", async () => {
      await givenPushedBranch();
      mockUpload();

      const result = await runCurrent("--branch", "api", "--branch", "web");

      t.expectResult(result).toSucceed();
      expect(uploads[0]?.body).toMatch(/name="branches"\r\n\r\napi\r\n/);
      expect(uploads[0]?.body).toMatch(/name="branches"\r\n\r\nweb\r\n/);
    });

    it("leaves out the branch when HEAD is detached", async () => {
      await givenPushedBranch();
      await git("checkout", "--quiet", "--detach");
      mockUpload();

      const result = await runCurrent();

      t.expectResult(result).toSucceed();
      expect(uploads[0]?.body).not.toContain('name="source_branch"');
    });

    it("doesn't check git for --file", async () => {
      await givenPushedBranch();
      await git("commit", "--quiet", "--allow-empty", "-m", "local");
      const file = await plant("s.jsonl", claudeLines("/x", "hi"));
      mockUpload();

      const result = await t.run(
        "sessions",
        "import",
        "--file",
        file,
        "--app-id",
        APP_ID,
        "--token",
        TOKEN,
      );

      t.expectResult(result).toSucceed();
      expect(uploads[0]?.body).not.toContain('name="source_branch"');
    });
  });

  it("teleports a claude.ai session, drops the teleport exchange, and cleans up", async () => {
    // The run's folder is a checkout whose origin is a local bare repo.
    await execa("git", ["init", "--quiet", "--bare", "origin.git"], {
      cwd: home(),
    });
    await execa("git", ["init", "--quiet"], { cwd: home() });
    await execa(
      "git",
      ["remote", "add", "origin", join(home(), "origin.git")],
      {
        cwd: home(),
      },
    );
    // A stand-in for `claude --teleport <id> -p "Reply with OK."`.
    const fakeClaude = await plant(
      "fake-claude.mjs",
      `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [flag, id] = process.argv.slice(2);
if (flag !== "--teleport" || id !== "session_01AbC") process.exit(1);
const cwd = process.cwd();
const dir = join(process.env.HOME, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
mkdirSync(dir, { recursive: true });
const lines = [
  { type: "queue-operation", operation: "enqueue", content: "Reply with OK." },
  { type: "user", cwd, message: { role: "user", content: "Cloud question" } },
  { type: "assistant", cwd, message: { role: "assistant", content: [{ type: "text", text: "Cloud answer" }] } },
  { type: "user", isMeta: true, cwd, message: { role: "user", content: "This session is being continued from another machine. Application state may have changed." } },
  { type: "user", cwd, message: { role: "user", content: "Reply with OK." } },
  { type: "assistant", cwd, message: { role: "assistant", content: [{ type: "text", text: "OK" }] } },
];
writeFileSync(join(dir, "local-id.jsonl"), lines.map((l) => JSON.stringify(l)).join("\\n") + "\\n");
`,
    );
    await chmod(fakeClaude, 0o755);
    t.givenClaudeBin(fakeClaude);
    mockUpload();

    const result = await t.run(
      "sessions",
      "import",
      "https://claude.ai/code/session_01AbC?from=cli&m=0",
      "--app-id",
      APP_ID,
      "--token",
      TOKEN,
    );

    t.expectResult(result).toSucceed();
    const body = uploads[0]?.body ?? "";
    expect(body).toContain("Cloud question");
    expect(body).toContain("Cloud answer");
    expect(body).not.toContain("Reply with OK.");
    expect(body).not.toContain("continued from another machine");
    // The checkout here is dirty, but a link's changes live in the cloud.
    expect(body).not.toContain('name="source_branch"');
    // The teleported project folder is gone.
    expect(await readdir(join(home(), ".claude", "projects"))).toEqual([]);
  });

  it("explains that Claude Code is needed when teleport fails", async () => {
    await execa("git", ["init", "--quiet", "--bare", "origin.git"], {
      cwd: home(),
    });
    await execa("git", ["init", "--quiet"], { cwd: home() });
    await execa(
      "git",
      ["remote", "add", "origin", join(home(), "origin.git")],
      {
        cwd: home(),
      },
    );
    t.givenClaudeBin(join(home(), "no-such-claude"));

    const result = await t.run(
      "sessions",
      "import",
      "claude --teleport session_01AbC",
      "--app-id",
      APP_ID,
      "--token",
      TOKEN,
    );

    t.expectResult(result).toFail();
    t.expectResult(result).toContain(
      "Claude Code must be installed and signed in to the same claude.ai account",
    );
  });
});
