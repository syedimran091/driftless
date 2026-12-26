/** A network cable that can be pulled out. */
import type { Link, Transport } from "../client/client.ts";
import type { Request } from "./server.worker.ts";

export class DemoNetwork implements Transport {
  latency = 40;
  private plugged = true;
  private readonly cut = new Set<() => void>();
  private readonly server: Worker;
  private readonly userId: string;

  constructor(server: Worker, userId: string) {
    this.server = server;
    this.userId = userId;
  }

  setPlugged(plugged: boolean): void {
    this.plugged = plugged;
    if (!plugged) for (const cut of [...this.cut]) cut();
  }

  private ask(request: { t: "connect" } | { t: "bootstrap"; clientId: string }): MessagePort {
    const { port1, port2 } = new MessageChannel();
    this.server.postMessage({ ...request, userId: this.userId, port: port2 } satisfies Request, [port2]);
    return port1;
  }

  connect(events: Parameters<Transport["connect"]>[0]): Link {
    if (!this.plugged) {
      const timer = setTimeout(() => events.closed(), 50);
      return { send: () => {}, close: () => clearTimeout(timer) };
    }
    const port = this.ask({ t: "connect" });
    let alive = true;
    const end = (tell: boolean) => {
      if (!alive) return;
      alive = false;
      this.cut.delete(pull);
      port.postMessage(null);
      if (tell) events.closed();
    };
    const pull = () => end(true);
    this.cut.add(pull);
    // Each message takes `latency` to arrive, and dies with the connection if that ends first.
    const later = (run: () => void) => setTimeout(() => alive && run(), this.latency);
    port.onmessage = ({ data }: MessageEvent<string | null>) => later(() => (data === "open" ? events.open() : data === null ? end(true) : events.message(data)));
    return { send: (json) => void later(() => port.postMessage(json)), close: () => end(false) };
  }

  bootstrap(clientId: string) {
    if (!this.plugged) return Promise.reject(new Error("offline"));
    const port = this.ask({ t: "bootstrap", clientId });
    return new Promise<never>((resolve) => (port.onmessage = ({ data }) => setTimeout(() => resolve(data as never), this.latency)));
  }
}
