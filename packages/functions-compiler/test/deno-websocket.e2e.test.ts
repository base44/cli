import { Miniflare } from "miniflare";
import { expect, it } from "vitest";
import { bundleAppOrThrow, bundleOrThrow } from "./helpers";
import { WFP_COMPAT_DATE } from "./workerd";

const handler = `
Deno.serve(async req => {
  if (req.headers.get("authorization") !== "Bearer local-test") return new Response(null, {status: 401});
  try {
    const options = {protocol: "echo.v1", idleTimeout: 0};
    if (req.headers.has("timeout")) options.idleTimeout = 30;
    if (req.headers.has("default-timeout")) delete options.idleTimeout;
    if (req.headers.has("raw")) options.socket = {};
    const {socket, response} = Deno.upgradeWebSocket(req.headers.has("clone") ? req.clone() : req, options);
    if (req.headers.has("twice")) Deno.upgradeWebSocket(req, options);
    if (req.headers.has("cancel")) return new Response(null, {status: 403});
    const initial = socket.readyState;
    socket.onopen = () => socket.send([initial,socket.readyState,socket.binaryType,socket.protocol].join("|"));
    socket.onmessage = event => {
      if (event.data === "bye") socket.close(4001, "done");
      else socket.send(event.data);
    };
    return response;
  } catch (error) { return new Response(error.message, {status: 400}); }
});`;

it.each([
  "single",
  "shard",
])("upgrades an authenticated %s request, echoes binary and closes on reconnect", async (mode) => {
  const contents =
    mode === "shard"
      ? await bundleAppOrThrow(
          [{ name: "echo", files: { "main.ts": handler } }],
          true,
        )
      : await bundleOrThrow(handler);
  const mf = new Miniflare({
    host: "127.0.0.1",
    compatibilityDate: WFP_COMPAT_DATE,
    compatibilityFlags: ["nodejs_compat"],
    modules: [{ type: "ESModule", path: "_bundled.mjs", contents }],
  });
  try {
    const headers = {
      Upgrade: "websocket",
      "Base44-Function-Name": "echo",
      authorization: "Bearer local-test",
      "Sec-WebSocket-Protocol": "other, echo.v1",
    };
    const fetch = (extra = {}) =>
      mf.dispatchFetch("http://localhost/", {
        headers: { ...headers, ...extra },
      });
    for (const [extra, status] of [
      [{ authorization: "" }, 401],
      [{ "Sec-WebSocket-Protocol": "other" }, 400],
      [{ timeout: "yes" }, 400],
      [{ "default-timeout": "yes" }, 400],
      [{ raw: "yes" }, 400],
      [{ clone: "yes" }, 400],
      [{ twice: "yes" }, 400],
      [{ cancel: "yes" }, 403],
    ] as const) {
      const denied = await fetch(extra);
      expect(denied.status).toBe(status);
      expect(denied.webSocket).toBeFalsy();
    }
    for (let i = 0; i < 2; i++) {
      const res = await fetch();
      expect(res.status, await res.text()).toBe(101);
      expect(res.headers.get("Sec-WebSocket-Protocol")).toBe("echo.v1");
      const client = res.webSocket!;
      const messages: unknown[] = [];
      const done = new Promise((resolve) =>
        client.addEventListener("close", (e) => resolve([e.code, e.reason])),
      );
      client.addEventListener("message", (e) => {
        messages.push(
          typeof e.data === "string" ? e.data : [...new Uint8Array(e.data)],
        );
        if (messages.length === 2) client.send("bye");
      });
      client.accept();
      client.send(new Uint8Array([0, 255, i]));
      expect(await done).toEqual([4001, "done"]);
      expect(messages).toEqual(["0|1|arraybuffer|", [0, 255, i]]);
    }
  } finally {
    await mf.dispose();
  }
}, 15000);
