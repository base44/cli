import { describe, expect, it, vi } from "vitest";

const cloudflareConnect = vi.hoisted(() =>
  vi.fn((address: unknown) => ({ real: address })),
);
vi.mock("cloudflare:sockets", () => ({ connect: cloudflareConnect }));

import { http } from "../src/private-data-sources/http";
import { mysql } from "../src/private-data-sources/mysql";
import { buildNodeNetSocket } from "../src/private-data-sources/node-net-adapter";
import { postgres } from "../src/private-data-sources/postgres";
import { connect as socketsConnect } from "../src/private-data-sources/sockets";
import { sqlserver } from "../src/private-data-sources/sqlserver";
import { runWithWorkerEnvironment } from "../src/runtime-context";

type WorkerEnv = Record<string, unknown>;

function withEnvironment<T>(
  env: WorkerEnv,
  callback: () => T,
  props?: Record<string, unknown>,
): T {
  return runWithWorkerEnvironment(
    {
      env: "preview",
      secrets: env,
      workerEnv: env,
      props,
      waitUntil() {},
    },
    callback,
  );
}

function manifest(
  type: string,
  bindingName: string,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify([
    {
      name: "Primary",
      type,
      bindingName,
      ...extra,
    },
  ]);
}

describe("request-scoped private data source bindings", () => {
  it("uses the current HTTP binding and manifest for every fetch", async () => {
    const fetchA = vi.fn(
      async (request: RequestInfo | URL) =>
        new Response(`a:${String(request)}`),
    );
    const fetchB = vi.fn(
      async (request: RequestInfo | URL) =>
        new Response(`b:${String(request)}`),
    );
    const envA = {
      BASE44_PRIVATE_DATA_SOURCES: manifest("http", "HTTP_A", {
        baseUrl: "https://a.internal",
      }),
      HTTP_A: { fetch: fetchA },
    };
    const envB = {
      BASE44_PRIVATE_DATA_SOURCES: manifest("http", "HTTP_B", {
        baseUrl: "https://b.internal",
      }),
      HTTP_B: { fetch: fetchB },
    };
    const source = http("Primary");

    await withEnvironment(envA, () => source.fetch("/health"));
    await withEnvironment(envB, () => source.fetch("/health"));

    expect(fetchA).toHaveBeenCalledWith("https://a.internal/health", undefined);
    expect(fetchB).toHaveBeenCalledWith("https://b.internal/health", undefined);
  });

  it("resolves a deferred HTTP raw binding from the current manifest", () => {
    const source = http("Primary");
    const fixedBinding = { fetch: vi.fn() };
    const fixedEnv = {
      BASE44_PRIVATE_DATA_SOURCES: manifest("http", "HTTP_FIXED"),
      HTTP_FIXED: fixedBinding,
    };
    const networkEnv = {
      BASE44_PRIVATE_DATA_SOURCES: manifest("http", "HTTP_NETWORK", {
        networkScope: "network",
      }),
      HTTP_NETWORK: { fetch: vi.fn() },
    };

    expect(withEnvironment(fixedEnv, () => source.binding)).toBe(fixedBinding);
    expect(withEnvironment(networkEnv, () => source.binding)).toBeUndefined();
  });

  it("uses the current TCP binding for every connection", () => {
    const connectA = vi.fn(() => "socket-a");
    const connectB = vi.fn(() => "socket-b");
    const envA = {
      BASE44_PRIVATE_DATA_SOURCES: manifest("sqlserver", "TCP_A", {
        host: "db-a.internal",
        port: 1433,
      }),
      TCP_A: { connect: connectA },
    };
    const envB = {
      BASE44_PRIVATE_DATA_SOURCES: manifest("sqlserver", "TCP_B", {
        host: "db-b.internal",
        port: 1434,
      }),
      TCP_B: { connect: connectB },
    };
    const source = sqlserver("Primary");

    expect(withEnvironment(envA, () => source.connect())).toBe("socket-a");
    expect(withEnvironment(envB, () => source.connect())).toBe("socket-b");
    expect(connectA).toHaveBeenCalledWith(
      { hostname: "db-a.internal", port: 1433 },
      undefined,
    );
    expect(connectB).toHaveBeenCalledWith(
      { hostname: "db-b.internal", port: 1434 },
      undefined,
    );
  });

  it("reads Hyperdrive properties from the current request binding", () => {
    const envA = {
      BASE44_PRIVATE_DATA_SOURCES: manifest("postgres", "PG_A"),
      PG_A: { connectionString: "postgres://a" },
    };
    const envB = {
      BASE44_PRIVATE_DATA_SOURCES: manifest("postgres", "PG_B"),
      PG_B: { connectionString: "postgres://b" },
    };
    const source = postgres("Primary");

    expect(withEnvironment(envA, () => source.connectionString)).toBe(
      "postgres://a",
    );
    expect(withEnvironment(envB, () => source.connectionString)).toBe(
      "postgres://b",
    );
  });
});

describe("Hyperdrive sources served by the workspace's PDS gateway", () => {
  const gateway = () => ({
    connect: vi.fn((address: string) => `socket:${address}`),
  });

  it("needs no manifest or binding: the connection string names a virtual host the socket shim sends to the gateway", () => {
    const PDS = gateway();
    const props = { PDS };
    const source = postgres("Customer DB");

    const connectionString = withEnvironment(
      {},
      () => source.connectionString,
      props,
    );
    expect(connectionString).toBe(
      "postgresql://base44:base44@base44-private-customer_db:5432/default",
    );
    expect(
      withEnvironment(
        {},
        () => socketsConnect("base44-private-customer_db:5432"),
        props,
      ),
    ).toBe("socket:customer_db.postgres:5432");
    expect(PDS.connect).toHaveBeenCalledTimes(1);
  });

  it("keeps a binding the app was deployed with, so moving a workspace to the gateway breaks no live app", () => {
    const PDS = gateway();
    const env = {
      BASE44_PRIVATE_DATA_SOURCES: JSON.stringify([
        {
          name: "Primary",
          type: "mysql",
          bindingName: "MY_A",
          bindingKind: "hyperdrive",
        },
      ]),
      MY_A: { connectionString: "mysql://hyperdrive" },
    };
    expect(
      withEnvironment(env, () => mysql("Primary").connectionString, { PDS }),
    ).toBe("mysql://hyperdrive");
    expect(PDS.connect).not.toHaveBeenCalled();
  });

  it("leaves every other address on the real cloudflare:sockets, and without a gateway reports the source as unbound", () => {
    expect(
      withEnvironment(
        {},
        () => socketsConnect("db.example.com:5432", { secureTransport: "on" }),
        { PDS: gateway() },
      ),
    ).toEqual({
      real: "db.example.com:5432",
    });
    expect(cloudflareConnect).toHaveBeenCalledWith("db.example.com:5432", {
      secureTransport: "on",
    });
    expect(() =>
      withEnvironment({}, () => postgres("Nope").connectionString),
    ).toThrow(/not bound/);
  });
});

describe("node:net sockets over Cloudflare sockets", () => {
  it("closes when the server ends the connection, so a driver fails fast instead of waiting for its timeout", async () => {
    const server = {
      opened: Promise.resolve({}),
      closed: new Promise(() => {}),
      readable: new ReadableStream({
        start: (controller) => controller.close(),
      }),
      writable: new WritableStream(),
      close() {},
    };
    const socket = buildNodeNetSocket(server, "test source");
    socket.on("data", () => {});
    await new Promise((resolve) => socket.once("close", resolve));
  });
});
