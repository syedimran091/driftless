/** The real network: one WebSocket for changes, one HTTP request for the first download. */
import type { Transport } from "./client.ts";

export const webSocketTransport = (origin: string): Transport => ({
  connect(events) {
    const socket = new WebSocket(`${origin.replace(/^http/, "ws")}/sync`);
    socket.onopen = () => events.open();
    socket.onmessage = (event) => events.message(event.data as string);
    socket.onclose = () => events.closed();
    return {
      send: (json) => socket.readyState === WebSocket.OPEN && socket.send(json),
      close: () => socket.close(),
    };
  },
  async bootstrap(clientId) {
    const response = await fetch(`${origin}/api/bootstrap?client=${encodeURIComponent(clientId)}`, { credentials: "same-origin" });
    if (!response.ok) throw new Error(`The first download failed (${response.status})`);
    return response.json();
  },
});
