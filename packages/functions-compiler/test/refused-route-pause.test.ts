import { describe, expect, it, vi } from "vitest";

import { pauseRefusedRoutes } from "../src/refused-route-pause";

const API = "https://base44.app/api/apps/aaaaaaaaaaaaaaaaaaaaaaaa";
const ID = "0123456789abcdef01234567";
const LIMITED = { "retry-after": "30", "x-ratelimit-name": "entity_list" };

function setup(headers: Record<string, string> = LIMITED) {
  let invocation = {};
  const send = vi.fn<typeof fetch>(
    async () => new Response('{"message":"Rate limit exceeded"}', { status: 429, headers }),
  );
  const paused = pauseRefusedRoutes(send, () => invocation);
  return { send, paused, nextInvocation: () => (invocation = {}) };
}

describe("pauseRefusedRoutes", () => {
  it("answers the same route with the platform's refusal, without another request", async () => {
    const { send, paused } = setup();
    await paused(`${API}/entities/Task/${ID}`);
    const again = await paused(new Request(`${API}/entities/Note/${ID.replace("0", "f")}`));

    expect(send).toHaveBeenCalledTimes(1);
    expect(again.status).toBe(429);
    expect(again.headers.get("retry-after")).toBe("30");
    expect(await again.json()).toEqual({ message: "Rate limit exceeded" });
  });

  it("leaves the refusal it passes on readable", async () => {
    const { paused } = setup();
    const first = await paused(`${API}/entities/Task`);
    expect(await first.json()).toEqual({ message: "Rate limit exceeded" });
  });

  it.each([
    ["another method", `${API}/entities/Task`, { method: "POST" }],
    ["one record", `${API}/entities/Task/${ID}`, {}],
    ["distinct values", `${API}/entities/Task?distinct=status`, {}],
    ["the next page of distinct values", `${API}/entities/Task?cursor=abc`, {}],
    ["the User entity", `${API}/entities/User`, {}],
    ["another caller", `${API}/entities/Task`, { headers: { Authorization: "Bearer other" } }],
    ["another API key", `${API}/entities/Task`, { headers: { api_key: "other" } }],
    ["another app", "https://base44.app/api/apps/bbbbbbbbbbbbbbbbbbbbbbbb/entities/Task", {}],
    ["another API key in the address", `${API}/entities/Task?api_key=other`, {}],
    ["another session cookie", `${API}/entities/Task`, { headers: { Cookie: "access_token=other" } }],
  ])("still sends a request for %s", async (_name, url, init) => {
    const { send, paused } = setup();
    await paused(`${API}/entities/Task`);
    await paused(url, init);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("does not carry over to another run in the same isolate", async () => {
    const { send, paused, nextInvocation } = setup();
    await paused(`${API}/entities/Task`);
    nextInvocation();
    await paused(`${API}/entities/Task`);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("never holds back another service with a similar address", async () => {
    const { send, paused } = setup();
    await paused("https://example.com/api/entities/Task");
    await paused("https://example.com/api/entities/Task");
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("holds back only the function that was refused", async () => {
    const { send, paused } = setup({ ...LIMITED, "x-ratelimit-name": "backend_function_trigger" });
    await paused(`${API}/functions/sync`, { method: "POST" });
    await paused(`${API}/functions/sync`, { method: "POST" });
    expect(send).toHaveBeenCalledTimes(1);
    await paused(`${API}/functions/other`, { method: "POST" });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["its own refusal", { "retry-after": "30" }],
    ["its own one-second refusal", { "retry-after": "1" }],
    ["a refusal that ends at a date", { "retry-after": new Date(Date.now() + 60_000).toUTCString() }],
    ["another limit's name", { "retry-after": "30", "x-ratelimit-name": "my_limit" }],
    ["an entity refusal it passes on", LIMITED],
  ])("holds back a function that answers with %s", async (_name, headers) => {
    const { send, paused } = setup(headers);
    await paused(`${API}/functions/sync`, { method: "POST" });
    const again = await paused(`${API}/functions/sync`, { method: "POST" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(again.status).toBe(429);
  });

  it.each([
    ["a function's 429 without Retry-After", "functions/sync", {}],
    ["an unnamed 429 from an integration endpoint", "integration-endpoints/Core", { "retry-after": "30" }],
  ])("doesn't hold back after %s", async (_name, path, headers) => {
    const { send, paused } = setup(headers as Record<string, string>);
    await paused(`${API}/${path}`, { method: "POST" });
    await paused(`${API}/${path}`, { method: "POST" });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("holds back only the same page, because a cursor can continue distinct values", async () => {
    const { send, paused } = setup({ ...LIMITED, "x-ratelimit-name": "entity_scan" });
    await paused(`${API}/entities/Task/v2/list?cursor=a`);
    await paused(`${API}/entities/Task/v2/list?cursor=a`);
    expect(send).toHaveBeenCalledTimes(1);
    await paused(`${API}/entities/Task/v2/list?cursor=b`);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("rejects a cancelled request at once, as fetch does", async () => {
    const { send, paused } = setup();
    const refuse = send.getMockImplementation()!;
    send.mockImplementation(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return refuse(...args);
    });
    await paused(`${API}/entities/Task`);
    const start = Date.now();
    await expect(paused(`${API}/entities/Task`, { signal: AbortSignal.abort() })).rejects.toThrow("aborted");
    const request = new Request(`${API}/entities/Task`, { signal: AbortSignal.timeout(20) });
    await expect(paused(request)).rejects.toThrow("timeout");
    expect(Date.now() - start).toBeLessThan(200);
  });

  it("takes as long to refuse as the platform did, so a loop doesn't rush through its items", async () => {
    const { send, paused } = setup();
    const refuse = send.getMockImplementation()!;
    send.mockImplementation(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return refuse(...args);
    });
    await paused(`${API}/entities/Task`);
    const start = Date.now();
    await paused(`${API}/entities/Task`);
    expect(send).toHaveBeenCalledTimes(1);
    expect(Date.now() - start).toBeGreaterThanOrEqual(190);
  });

  it("asks the platform again within seconds, whatever Retry-After says", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { send, paused } = setup();
      await paused(`${API}/entities/Task`);
      vi.setSystemTime(Date.now() + 5_001);
      await paused(`${API}/entities/Task`);
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
