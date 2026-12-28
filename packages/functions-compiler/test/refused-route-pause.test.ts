import { describe, expect, it, vi } from "vitest";

import { pauseRefusedRoutes } from "../src/refused-route-pause";

const API = "https://base44.app/api/apps/app1";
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
    ["another app", "https://base44.app/api/apps/app2/entities/Task", {}],
    ["another service", "https://example.com/v1/entities", {}],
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

  it("ignores a 429 that doesn't come from the platform's limiter", async () => {
    const { send, paused } = setup({ "retry-after": "30" });
    await paused(`${API}/functions/sync`);
    await paused(`${API}/functions/sync`);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("keeps calling a function that passes on a refusal it got itself", async () => {
    const relayed = setup();
    await relayed.paused(`${API}/functions/sync`);
    await relayed.paused(`${API}/functions/sync`);
    expect(relayed.send).toHaveBeenCalledTimes(2);

    const refused = setup({ ...LIMITED, "x-ratelimit-name": "backend_function_trigger" });
    await refused.paused(`${API}/functions/sync`);
    await refused.paused(`${API}/functions/sync`);
    expect(refused.send).toHaveBeenCalledTimes(1);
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
