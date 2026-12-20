// Test stub for the `npm:@base44/sdk` external import in src/shim/actor.ts.
// At deploy the Deno resolver bundles the real SDK. Here a client made with a
// serviceToken has `asServiceRole.actors` shaped like the SDK's (a sync room
// selector whose methods are async calls), recording each call it receives.
export const actorMethodCalls: unknown[][] = [];

export function createClient(config: { serviceToken?: string }): unknown {
  if (!config.serviceToken) return { config };
  const actors = new Proxy(
    {},
    {
      get: (_actors, name) => (instanceId: string) =>
        new Proxy(
          {},
          {
            get: (_ref, method) =>
              method === "then"
                ? undefined
                : async (input?: unknown) => {
                    actorMethodCalls.push([
                      config.serviceToken,
                      name,
                      instanceId,
                      method,
                      input,
                    ]);
                    return { ok: true };
                  },
          },
        ),
    },
  );
  return { config, asServiceRole: { actors } };
}
