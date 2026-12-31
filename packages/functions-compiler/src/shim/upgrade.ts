declare const WebSocketPair: new () => [WebSocket, WebSocket & { accept(): void }];

type Upgrade = { response: Response; socket: WebSocket & { accept(): void } };
const upgrades = new WeakMap<Request, Upgrade | null>();

export function upgradeWebSocket(request: Request, options?: { protocol?: string; idleTimeout?: number }) {
  if (upgrades.get(request) !== null || request.method !== "GET" || request.bodyUsed) {
    throw new TypeError("Expected a WebSocket upgrade request");
  }
  // Workers cannot send the ping frames used by Deno's default 30-second heartbeat.
  if (options?.idleTimeout !== 0 || Object.keys(options).some(k => k !== "protocol" && k !== "idleTimeout")) {
    throw new TypeError("Workers require idleTimeout: 0 and do not support a raw upgrade socket");
  }
  const { protocol } = options;
  const headers = new Headers();
  if (protocol !== undefined) {
    const offered = request.headers.get("Sec-WebSocket-Protocol")?.split(",").map(s => s.trim());
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(protocol) || !offered?.includes(protocol)) {
      throw new TypeError("WebSocket protocol was not offered");
    }
    headers.set("Sec-WebSocket-Protocol", protocol);
  }

  const { 0: client, 1: socket } = new WebSocketPair();
  socket.binaryType = "arraybuffer";
  Object.defineProperty(socket, "readyState", { configurable: true, value: WebSocket.CONNECTING });
  const init = { status: 101, headers, webSocket: client };
  const response = new Response(null, init);
  upgrades.set(request, { socket, response });
  return { socket, response };
}

// Only open a pair if the handler actually returns its upgrade response.
export async function handleUpgrade(request: Request, run: () => Response | Promise<Response>) {
  upgrades.set(request, null);
  try {
    const response = await run();
    const upgrade = upgrades.get(request);
    if (upgrade && upgrade.response === response) {
      upgrade.socket.accept();
      Reflect.deleteProperty(upgrade.socket, "readyState");
      upgrade.socket.dispatchEvent(new Event("open"));
    }
    return response;
  } finally {
    upgrades.delete(request);
  }
}
