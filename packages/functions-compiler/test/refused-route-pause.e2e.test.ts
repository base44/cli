import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { brotliCompressSync, gzipSync } from "node:zlib";

import { expect, it } from "vitest";

import { bundleAppOrThrow } from "./helpers";
import { runInWorkerd } from "./workerd";

it.each([
  ["plain", (body: string) => body],
  ["gzip", gzipSync],
  ["br", brotliCompressSync],
])("a function that loops over records stops calling a route the platform refused (%s)", async (encoding, encode) => {
  let received = 0;
  const server = createServer((_request, response) => {
    received += 1;
    const refused = received > 3;
    response.writeHead(refused ? 429 : 200, {
      "content-type": "application/json",
      ...(encoding === "plain" ? {} : { "content-encoding": encoding }),
      ...(refused ? { "retry-after": "30", "x-ratelimit-name": "entity_get" } : {}),
    });
    response.end(encode(JSON.stringify(refused ? { message: "Rate limit exceeded" } : { id: "1" })));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const code = await bundleAppOrThrow([
      {
        name: "sync",
        entry: "main.ts",
        files: {
          "main.ts": `
import { createClientFromRequest } from "npm:@base44/sdk@0.8.54";
Deno.serve(async (req) => {
  const base44 = createClientFromRequest(req);
  const statuses = [];
  for (let i = 0; i < 20; i++) {
    const id = i.toString(16).padStart(24, "0");
    try { await base44.asServiceRole.entities.Task.get(id); statuses.push(200); }
    catch (error) { statuses.push(error.status + " " + error.message); }
  }
  return Response.json(statuses);
});`,
        },
      },
    ]);
    const { text } = await runInWorkerd(code, {
      headers: {
        "Base44-Function-Name": "sync",
        "Base44-App-Id": "a".repeat(24),
        "Base44-Api-Url": `http://127.0.0.1:${port}`,
        "Base44-Service-Authorization": "Bearer service",
      },
    });

    expect(JSON.parse(text)).toEqual([
      ...Array(3).fill(200),
      ...Array(17).fill("429 Rate limit exceeded"),
    ]);
    expect(received).toBe(4);
  } finally {
    server.close();
  }
});
