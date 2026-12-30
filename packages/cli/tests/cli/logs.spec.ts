import { describe, expect, it } from "vitest";
import {
  countDropTowardGivingUp,
  type FollowState,
  type LogEntry,
  printStreamUntilEnd,
  selectNewEntries,
  shouldGiveUpStreaming,
} from "@/cli/commands/project/logs.js";
import {
  isWorthReconnecting,
  parseStreamEvent,
  readStreamEvents,
} from "@/core/resources/function/index.js";
import { fixture, setupCLITests } from "./testkit/index.js";

async function waitForStderr(
  handle: { readonly stderr: readonly string[] },
  pattern: RegExp,
  timeoutMs = 5000,
) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pattern.test(handle.stderr.join(""))) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(
    `Timed out waiting for stderr matching ${pattern}. stderr: ${handle.stderr.join("")}`,
  );
}

function entry(time: string, message: string): LogEntry {
  return { time, level: "info", message, source: "fn" };
}

describe("selectNewEntries (follow dedup)", () => {
  const empty: FollowState = { lastTime: "", boundaryKeys: new Set() };

  it("returns all entries on the first poll and tracks the boundary", () => {
    const entries = [
      entry("2024-01-15T10:00:00Z", "a"),
      entry("2024-01-15T10:00:01Z", "b"),
    ];
    const { fresh, nextState } = selectNewEntries(entries, empty);

    expect(fresh).toHaveLength(2);
    expect(nextState.lastTime).toBe("2024-01-15T10:00:01Z");
    expect(nextState.boundaryKeys.has("2024-01-15T10:00:01Z b")).toBe(true);
  });

  it("drops entries already shown at the boundary timestamp", () => {
    const first = selectNewEntries(
      [entry("2024-01-15T10:00:01Z", "b")],
      empty,
    ).nextState;

    const { fresh, nextState } = selectNewEntries(
      [entry("2024-01-15T10:00:01Z", "b"), entry("2024-01-15T10:00:02Z", "c")],
      first,
    );

    expect(fresh.map((e) => e.message)).toEqual(["c"]);
    expect(nextState.lastTime).toBe("2024-01-15T10:00:02Z");
  });

  it("keeps a new entry sharing the boundary timestamp", () => {
    const first = selectNewEntries(
      [entry("2024-01-15T10:00:01Z", "b")],
      empty,
    ).nextState;

    const { fresh, nextState } = selectNewEntries(
      [entry("2024-01-15T10:00:01Z", "b"), entry("2024-01-15T10:00:01Z", "b2")],
      first,
    );

    expect(fresh.map((e) => e.message)).toEqual(["b2"]);
    expect(nextState.boundaryKeys.has("2024-01-15T10:00:01Z b")).toBe(true);
    expect(nextState.boundaryKeys.has("2024-01-15T10:00:01Z b2")).toBe(true);
  });

  it("returns nothing and preserves state when no new entries arrive", () => {
    const first = selectNewEntries(
      [entry("2024-01-15T10:00:01Z", "b")],
      empty,
    ).nextState;

    const { fresh, nextState } = selectNewEntries(
      [entry("2024-01-15T10:00:01Z", "b")],
      first,
    );

    expect(fresh).toHaveLength(0);
    expect(nextState).toBe(first);
  });
});

describe("parseStreamEvent (SSE log stream)", () => {
  it("parses an unnamed data payload into a log event", () => {
    const event = parseStreamEvent(
      "",
      '{"time":"2024-01-15T10:00:00Z","level":"info","function":"my-fn","message":"hello"}',
    );

    expect(event).toEqual({
      kind: "log",
      log: {
        time: "2024-01-15T10:00:00Z",
        level: "info",
        function: "my-fn",
        message: "hello",
      },
    });
  });

  it("normalizes level warn to warning", () => {
    const event = parseStreamEvent(
      "",
      '{"time":"2024-01-15T10:00:00Z","level":"warn","function":"my-fn","message":"careful"}',
    );

    expect(event?.kind === "log" && event.log.level).toBe("warning");
  });

  it("keeps unattributed lines (null function)", () => {
    const event = parseStreamEvent(
      "",
      '{"time":"2024-01-15T10:00:00Z","level":"error","function":null,"message":"boom"}',
    );

    expect(event?.kind === "log" && event.log.function).toBeNull();
  });

  it("parses the typed end event with reason and retriable", () => {
    const event = parseStreamEvent(
      "end",
      '{"reason":"tail_unavailable","retriable":false}',
    );

    expect(event).toEqual({
      kind: "end",
      end: { reason: "tail_unavailable", retriable: false },
    });
  });

  it("ignores unknown event names", () => {
    expect(
      parseStreamEvent("progress", '{"reason":"x","retriable":true}'),
    ).toBeNull();
  });

  it("ignores malformed payloads", () => {
    expect(parseStreamEvent("", "not-json")).toBeNull();
    expect(parseStreamEvent("", '{"level":"info"}')).toBeNull();
    expect(parseStreamEvent("end", '{"reason":"x"}')).toBeNull();
  });
});

function streamOf(sse: string) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(sse));
      controller.close();
    },
  });
}

async function collect(sse: string) {
  const events = [];
  for await (const event of readStreamEvents(streamOf(sse))) events.push(event);
  return events;
}

describe("readStreamEvents (keepalive comments)", () => {
  it("keeps ids scoped to a single row across split chunks and old publishers", async () => {
    const data =
      'data: {"time":"t","message":"same","function":null,"level":"info"}\n\n';
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of [
          "id: ab",
          "c\r\n",
          data,
          "id: bad\n",
          "data: invalid\n\n",
          data,
        ]) {
          controller.enqueue(new TextEncoder().encode(chunk));
        }
        controller.close();
      },
    });
    const ids = [];
    for await (const event of readStreamEvents(body)) {
      if (event.kind === "log") ids.push(event.id);
    }
    expect(ids).toEqual(["abc", undefined]);
  });

  it("surfaces a keepalive comment as a ping", async () => {
    expect(await collect(": ping\n\n")).toEqual([{ kind: "ping" }]);
  });

  it("keeps reading log frames that follow a ping", async () => {
    const logFrame =
      'data: {"time":"2026-01-01T00:00:00Z","level":"info","function":"fn","message":"hi"}\n\n';
    const events = await collect(`: ping\n\n${logFrame}`);
    expect(events.map((event) => event.kind)).toEqual(["ping", "log"]);
  });
});

describe("printStreamUntilEnd (liveness)", () => {
  async function* pings(count: number) {
    for (let sent = 0; sent < count; sent++) yield { kind: "ping" } as const;
  }

  it("treats a ping-only connection as proven alive", async () => {
    const ending = await printStreamUntilEnd(pings(1), undefined, false, "");
    expect(ending.provedAlive).toBe(true);
    expect(ending.end).toBeNull();
  });

  it("treats a connection that sent nothing as unproven", async () => {
    const ending = await printStreamUntilEnd(pings(0), undefined, false, "");
    expect(ending.provedAlive).toBe(false);
  });
});

describe("stream drop budget", () => {
  const dropsAfter = (provedAlive: boolean, laps: number) => {
    let drops = 0;
    for (let lap = 0; lap < laps; lap++) {
      drops = countDropTowardGivingUp(drops, provedAlive);
    }
    return drops;
  };

  it("keeps reconnecting when pings proved the connection alive", () => {
    expect(shouldGiveUpStreaming(dropsAfter(true, 2))).toBe(false);
    expect(shouldGiveUpStreaming(dropsAfter(true, 10))).toBe(false);
  });

  it("falls back to polling after two connections die with nothing", () => {
    expect(shouldGiveUpStreaming(dropsAfter(false, 1))).toBe(false);
    expect(shouldGiveUpStreaming(dropsAfter(false, 2))).toBe(true);
  });

  it("counts a silent drop after a proven one toward the cap", () => {
    expect(
      shouldGiveUpStreaming(
        countDropTowardGivingUp(dropsAfter(true, 1), false),
      ),
    ).toBe(true);
  });
});

describe("isWorthReconnecting (stream connect failures)", () => {
  it("reconnects while the backend is rolling out", () => {
    expect(isWorthReconnecting(502)).toBe(true);
    expect(isWorthReconnecting(503)).toBe(true);
    expect(isWorthReconnecting(500)).toBe(true);
  });

  it("takes a deliberate refusal as the poll-fallback cue", () => {
    expect(isWorthReconnecting(404)).toBe(false);
    expect(isWorthReconnecting(401)).toBe(false);
    expect(isWorthReconnecting(403)).toBe(false);
  });
});

describe("logs command", () => {
  const t = setupCLITests();

  it("fetches and displays function logs when --function is specified", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));
    t.api.mockFunctionLogs("my-function", [
      {
        time: "2024-01-15T10:30:00.000Z",
        level: "info",
        message: "Processing request",
      },
      {
        time: "2024-01-15T10:30:00.050Z",
        level: "error",
        message: "Something went wrong",
      },
    ]);

    const result = await t.run("logs", "--function", "my-function");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Showing 2 function log entries");
    t.expectResult(result).toContain("Processing request");
    t.expectResult(result).toContain("Something went wrong");
  });

  it("does not load local resources when --function is specified", async () => {
    await t.givenLoggedInWithProject(fixture("invalid-entity"));
    t.api.mockFunctionLogs("my-function", []);

    const result = await t.run("logs", "--function", "my-function");

    t.expectResult(result).toSucceed();
  });

  it("fetches logs for multiple functions with --function comma-separated", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));
    t.api.mockFunctionLogs("fn1", [
      { time: "2024-01-15T10:30:00Z", level: "info", message: "From fn1" },
    ]);
    t.api.mockFunctionLogs("fn2", [
      { time: "2024-01-15T10:29:00Z", level: "info", message: "From fn2" },
    ]);

    const result = await t.run("logs", "--function", "fn1,fn2");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("From fn1");
    t.expectResult(result).toContain("From fn2");
  });

  it("fetches logs for all deployed functions inside a local project", async () => {
    await t.givenLoggedInWithProject(fixture("invalid-entity"));
    t.api.mockFunctionsList({
      functions: [
        {
          name: "remote-fn",
          deployment_id: "d1",
          entry: "entry.ts",
          files: [{ path: "entry.ts", content: "" }],
          automations: [],
        },
      ],
    });
    t.api.mockFunctionLogs("remote-fn", [
      {
        time: "2024-01-15T10:29:00Z",
        level: "info",
        message: "Remote function log",
      },
    ]);

    const result = await t.run("logs");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Remote function log");
  });

  it("fetches logs for path-named (zero-config) function", async () => {
    await t.givenLoggedInWithProject(fixture("with-zero-config-functions"));
    t.api.mockFunctionLogs("foo/bar", [
      {
        time: "2024-01-15T10:30:00.000Z",
        level: "info",
        message: "Path-named function log",
      },
    ]);

    const result = await t.run("logs", "--function", "foo/bar");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Path-named function log");
  });

  it("fetches logs for a specified function with --app-id outside a project", async () => {
    await t.givenLoggedIn({ email: "test@example.com", name: "Test User" });
    t.api.mockFunctionLogs("my-function", [
      {
        time: "2024-01-15T10:30:00.000Z",
        level: "info",
        message: "Projectless flag log",
      },
    ]);

    const result = await t.run(
      "logs",
      "--app-id",
      t.api.appId,
      "--function",
      "my-function",
    );

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Projectless flag log");
  });

  it("fetches logs for a specified function with BASE44_APP_ID outside a project", async () => {
    await t.givenLoggedIn({ email: "test@example.com", name: "Test User" });
    t.givenEnv({ BASE44_APP_ID: t.api.appId });
    t.api.mockFunctionLogs("my-function", [
      {
        time: "2024-01-15T10:30:00.000Z",
        level: "info",
        message: "Projectless env log",
      },
    ]);

    const result = await t.run("logs", "--function", "my-function");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Projectless env log");
  });

  it("fetches logs for all remote functions with --app-id outside a project", async () => {
    await t.givenLoggedIn({ email: "test@example.com", name: "Test User" });
    t.api.mockFunctionsList({
      functions: [
        {
          name: "remote-fn",
          deployment_id: "d1",
          entry: "entry.ts",
          files: [{ path: "entry.ts", content: "" }],
          automations: [],
        },
      ],
    });
    t.api.mockFunctionLogs("remote-fn", [
      {
        time: "2024-01-15T10:30:00.000Z",
        level: "info",
        message: "Remote function log",
      },
    ]);

    const result = await t.run("logs", "--app-id", t.api.appId);

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Remote function log");
  });

  it("shows no functions message when the app has no deployed functions", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));
    t.api.mockFunctionsList({ functions: [] });

    const result = await t.run("logs");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("No functions found in this app");
  });

  it("shows no logs message when empty", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));
    t.api.mockFunctionLogs("my-function", []);

    const result = await t.run("logs", "--function", "my-function");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("No logs found matching the filters.");
  });

  it("accepts --env prod and shows the published-app hint when empty", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));
    t.api.mockFunctionLogs("my-function", []);

    const result = await t.run(
      "logs",
      "--function",
      "my-function",
      "--env",
      "prod",
    );

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("No production logs found");
  });

  it("opens the successor before expiry and prints each shared event once", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));
    const row = (id: string, message: string) =>
      `id: ${id}\ndata: ${JSON.stringify({ time: "2026-01-01T00:00:00Z", level: "info", function: "fn", message })}\n\n`;
    const ready = "event: ready\ndata: {}\n\n";
    let sendOverlap: (() => void) | undefined;
    const queries: unknown[] = [];
    t.api.mockRoute(
      "GET",
      "/api/apps/:id/functions-mgmt/logs/stream",
      (req, res) => {
        queries.push(req.query);
        res.type("text/event-stream");
        if (!sendOverlap) {
          res.write(`${ready}${row("1", "before")}event: rotate\ndata: {}\n\n`);
          sendOverlap = () =>
            res.write(
              row("2", "connecting") + row("3", "same") + row("4", "same"),
            );
          return;
        }
        sendOverlap();
        res.write(
          ": ping\n\n" +
            ready +
            ": ping\n\n" +
            row("3", "same") +
            row("4", "same") +
            row("5", "after"),
        );
      },
    );
    const handle = await t.runLive(
      "logs",
      "--function",
      "fn",
      "--env",
      "prod",
      "--follow",
      "--json",
    );
    try {
      await handle.waitForOutput("after");
      const rows = handle.stdout
        .join("")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(rows.map((row) => row.message)).toEqual([
        "[fn] before",
        "[fn] connecting",
        "[fn] same",
        "[fn] same",
        "[fn] after",
      ]);
      expect(queries).toEqual(Array(2).fill({ function: "fn", env: "prod" }));
      expect(rows[0]).not.toHaveProperty("id");
    } finally {
      await handle.stop();
    }
  });

  it.each([
    "disconnected",
    "expired",
  ])("warns when a busy primary %s without a shared ID and keeps the replacement", async (ending) => {
    await t.givenLoggedInWithProject(fixture("basic"));
    const row = (id: string) =>
      `id: ${id}\ndata: ${JSON.stringify({ time: "t", level: "info", function: "fn", message: id })}\n\n`;
    let requests = 0;
    let interrupt: (() => void) | undefined;
    t.api.mockRoute(
      "GET",
      "/api/apps/:id/functions-mgmt/logs/stream",
      (_req, res) => {
        requests++;
        res.type("text/event-stream");
        res.write("event: ready\ndata: {}\n\n");
        if (requests === 1) {
          res.write("event: rotate\ndata: {}\n\n");
          interrupt = () => {
            if (ending === "disconnected") res.destroy();
            else
              res.end(
                row("primary-only") +
                  'event: end\ndata: {"reason":"stream_lifetime","retriable":true}\n\n',
              );
          };
        } else {
          res.write(row("successor-only"));
          setTimeout(() => interrupt?.(), 200);
        }
      },
    );
    const handle = await t.runLive(
      "logs",
      "--function",
      "fn",
      "--follow",
      "--json",
    );
    try {
      await handle.waitForOutput("successor-only");
      expect(handle.stderr.join("")).toContain("may be missing");
      expect(requests).toBe(2);
    } finally {
      await handle.stop();
    }
  });

  it("keeps printing from the primary after a refused replacement and warns if coverage breaks", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));
    const row = (message: string) =>
      `id: ${message}\ndata: ${JSON.stringify({ time: "t", level: "info", function: "fn", message })}\n\n`;
    let closePrimary: (() => void) | undefined;
    let requests = 0;
    t.api.mockRoute(
      "GET",
      "/api/apps/:id/functions-mgmt/logs/stream",
      (_req, res) => {
        requests++;
        if (requests === 2) {
          res.sendStatus(403);
          closePrimary?.();
          return;
        }
        res.type("text/event-stream");
        res.write("event: ready\ndata: {}\n\n");
        if (requests === 1) {
          res.write("event: rotate\ndata: {}\n\n");
          closePrimary = () =>
            res.end(
              `${row("still-live")}event: end\ndata: {"reason":"stream_lifetime","retriable":true}\n\n`,
            );
        } else {
          res.write(row("recovered"));
        }
      },
    );
    const handle = await t.runLive(
      "logs",
      "--function",
      "fn",
      "--follow",
      "--json",
    );
    try {
      await handle.waitForOutput("recovered");
      expect(handle.stderr.join("")).toContain("may be missing");
      expect(
        handle.stdout
          .join("")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line).message),
      ).toEqual(["[fn] still-live", "[fn] recovered"]);
    } finally {
      await handle.stop();
    }
  });

  it("polls without trying to stream when --follow is combined with --since", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));
    t.api.mockFunctionLogs("my-function", []);

    const handle = await t.runLive(
      "logs",
      "--function",
      "my-function",
      "--follow",
      "--since",
      "1h",
    );
    await waitForStderr(handle, /polls instead of streaming/);
    const result = await handle.stop();

    // The two stream-failure warnings would say "not available for this app" or
    // "Could not reach" instead, so this line is proof the stream was skipped.
    t.expectResult(result).toContain("--since reads the past");
  });

  it("rejects --follow combined with --order", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));

    const result = await t.run(
      "logs",
      "--function",
      "my-function",
      "--follow",
      "--order",
      "asc",
    );

    t.expectResult(result).toFail();
    t.expectResult(result).toContain("--order cannot be combined");
  });

  it("rejects --follow combined with --until", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));

    const result = await t.run(
      "logs",
      "--function",
      "my-function",
      "--follow",
      "--until",
      "1h",
    );

    t.expectResult(result).toFail();
    t.expectResult(result).toContain("--until cannot be combined");
  });

  it("rejects an invalid --env value", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));

    const result = await t.run(
      "logs",
      "--function",
      "my-function",
      "--env",
      "staging",
    );

    t.expectResult(result).toFail();
  });

  it("documents log filters in --help", async () => {
    const result = await t.run("logs", "--help");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("--level <level>");
    t.expectResult(result).toContain("all deployed functions");
    t.expectResult(result).toContain("the server returns at most 500");
    t.expectResult(result).toContain("Omit to read both");
  });

  it("filters function logs by --level", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));
    t.api.mockFunctionLogs("my-function", [
      {
        time: "2024-01-15T10:30:00.050Z",
        level: "error",
        message: "Error message",
      },
    ]);

    const result = await t.run(
      "logs",
      "--function",
      "my-function",
      "--level",
      "error",
    );

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Error message");
  });

  it("drops other levels client-side when the backend ignores --level", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));
    // The mock, like per-app Cloudflare deployments, ignores the level query
    // param and returns the full stream.
    t.api.mockFunctionLogs("my-function", [
      {
        time: "2024-01-15T10:30:00.050Z",
        level: "error",
        message: "Error message",
      },
      {
        time: "2024-01-15T10:30:01.050Z",
        level: "info",
        message: "Info message",
      },
      {
        time: "2024-01-15T10:30:02.050Z",
        // The wire value predates schema normalization to "warning".
        level: "warn" as "warning",
        message: "Warn message normalized to warning",
      },
    ]);

    const result = await t.run(
      "logs",
      "--function",
      "my-function",
      "--level",
      "error",
    );

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Error message");
    t.expectResult(result).toNotContain("Info message");
    t.expectResult(result).toNotContain("Warn message");
  });

  it("keeps normalized warn entries when filtering by --level warning", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));
    t.api.mockFunctionLogs("my-function", [
      {
        time: "2024-01-15T10:30:00.050Z",
        level: "warn" as "warning",
        message: "Warn message",
      },
      {
        time: "2024-01-15T10:30:01.050Z",
        level: "info",
        message: "Info message",
      },
    ]);

    const result = await t.run(
      "logs",
      "--function",
      "my-function",
      "--level",
      "warning",
    );

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Warn message");
    t.expectResult(result).toNotContain("Info message");
  });

  it("fails with invalid level option", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));

    const result = await t.run(
      "logs",
      "--function",
      "dummy",
      "--level",
      "invalid",
    );

    t.expectResult(result).toFail();
    t.expectResult(result).toContain("is invalid");
  });

  it("accepts 'warning' level values from Deno Deploy", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));
    t.api.mockFunctionLogs("my-function", [
      {
        time: "2024-01-15T10:30:00.000Z",
        level: "warning",
        message: "A warning from Deno",
      },
    ]);

    const result = await t.run("logs", "--function", "my-function");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("A warning from Deno");
    t.expectResult(result).toContain("WARNING");
  });

  it("fails when not in a project directory", async () => {
    await t.givenLoggedIn({ email: "test@example.com", name: "Test User" });

    const result = await t.run("logs");

    t.expectResult(result).toFail();
    t.expectResult(result).toContain("No Base44 app ID found");
  });

  it("shows deployed function names when a specified function is missing", async () => {
    await t.givenLoggedInWithProject(fixture("invalid-entity"));
    t.api.mockFunctionLogsError("missing-function", {
      status: 404,
      body: { error: "Not found" },
    });
    t.api.mockFunctionsList({
      functions: [
        {
          name: "available-function",
          deployment_id: "d1",
          entry: "entry.ts",
          files: [{ path: "entry.ts", content: "" }],
          automations: [],
        },
      ],
    });

    const result = await t.run("logs", "--function", "missing-function");

    t.expectResult(result).toFail();
    t.expectResult(result).toContain(
      "Available functions in this app: available-function",
    );
  });

  it("preserves the logs error when loading the 404 hint fails", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));
    t.api.mockFunctionLogsError("missing-function", {
      status: 404,
      body: { error: "Original logs error" },
    });
    t.api.mockFunctionsListError({
      status: 500,
      body: { error: "Function list error" },
    });

    const result = await t.run("logs", "--function", "missing-function");

    t.expectResult(result).toFail();
    t.expectResult(result).toContain("Original logs error");
    t.expectResult(result).toNotContain("Function list error");
  });

  it("fails when API returns error for function logs", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));
    t.api.mockFunctionLogsError("my-function", {
      status: 500,
      body: { error: "Server error" },
    });

    const result = await t.run("logs", "--function", "my-function");

    t.expectResult(result).toFail();
  });

  it("fails with invalid limit option", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));

    const result = await t.run("logs", "--limit", "9999");

    t.expectResult(result).toFail();
    t.expectResult(result).toContain("Invalid limit");
  });

  it("fails with invalid order option", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));

    const result = await t.run("logs", "--order", "RANDOM");

    t.expectResult(result).toFail();
    t.expectResult(result).toContain("is invalid");
  });

  it("passes filter options to API", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));
    t.api.mockFunctionLogs("my-function", []);

    const result = await t.run(
      "logs",
      "--function",
      "my-function",
      "--limit",
      "10",
      "--order",
      "asc",
    );

    t.expectResult(result).toSucceed();
  });

  it("outputs valid JSON with --json", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));
    t.api.mockFunctionLogs("my-function", [
      { time: "2024-01-15T10:30:00.000Z", level: "info", message: "Hello" },
    ]);

    const result = await t.run("logs", "--function", "my-function", "--json");

    t.expectResult(result).toSucceed();
    const stdout = result.stdout ?? "";
    const jsonStart = stdout.indexOf("[");
    const parsed = JSON.parse(stdout.slice(jsonStart));
    expect(parsed).toHaveLength(1);
    expect(parsed[0].message).toContain("Hello");
  });

  it("accepts relative time shortcuts for --since", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));
    t.api.mockFunctionLogs("my-function", [
      { time: "2024-01-15T10:30:00.000Z", level: "info", message: "Recent" },
    ]);

    const result = await t.run(
      "logs",
      "--function",
      "my-function",
      "--since",
      "1h",
    );

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Recent");
  });
});
