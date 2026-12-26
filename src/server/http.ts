/** The edges: HTTP, WebSockets, sign-in cookies and static files. No sync logic in here. */
import { createHmac, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import { pipeline } from "node:stream";
import { createGzip } from "node:zlib";
import { WebSocketServer } from "ws";
import type { SyncServer } from "./sync.ts";

const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".wasm": "application/wasm", ".json": "application/json" };
/** A client that reads slower than this falls behind on purpose: it is cut off and catches up later. */
const MAX_BUFFERED = 4 * 1024 * 1024;

export interface HttpOptions { secret: string; workspace: string; files?: string; maxPayload?: number }

export function httpServer(sync: SyncServer, { secret, workspace, files, maxPayload = 1024 * 1024 }: HttpOptions): Server {
  const sign = (userId: string) => createHmac("sha256", secret).update(userId).digest("base64url");
  const cookieFor = (userId: string) => `driftless=${encodeURIComponent(userId)}.${sign(userId)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`;
  const signedIn = (request: IncomingMessage): string | null => {
    const value = /(?:^|;\s*)driftless=([^;]+)/.exec(request.headers.cookie ?? "")?.[1];
    if (!value) return null;
    const dot = value.lastIndexOf(".");
    const userId = decodeURIComponent(value.slice(0, dot));
    const given = Buffer.from(value.slice(dot + 1)), wanted = Buffer.from(sign(userId));
    return given.length === wanted.length && timingSafeEqual(given, wanted) ? userId : null;
  };
  /** A page on another site must not be able to use this person's cookie. */
  const sameOrigin = (request: IncomingMessage) => !request.headers.origin || new URL(request.headers.origin).host === request.headers.host;

  const json = (request: IncomingMessage, response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    const text = JSON.stringify(body);
    const zip = text.length > 1024 && /\bgzip\b/.test(String(request.headers["accept-encoding"]));
    response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...(zip && { "content-encoding": "gzip" }), ...headers });
    if (!zip) return response.end(text);
    const gzip = createGzip({ level: 4 });
    pipeline(gzip, response, () => {});
    gzip.end(text);
  };

  async function route(request: IncomingMessage, response: ServerResponse): Promise<unknown> {
    const url = new URL(request.url ?? "/", "http://localhost");
    const userId = signedIn(request);
    if (url.pathname === "/healthz") {
      await sync.db.query("select 1");
      return json(request, response, 200, { ok: true });
    }
    if (url.pathname === "/api/people") {
      const people = await sync.db.query("select id, name, hue from users where workspace_id = $1 order by id limit 20", [workspace]);
      return json(request, response, 200, { people, me: userId });
    }
    // This is a demo sign-in: anyone can be anyone. Put a real identity provider here.
    if (url.pathname === "/api/sign-in" && request.method === "POST") {
      if (!sameOrigin(request)) return json(request, response, 403, {});
      const id = url.searchParams.get("as") ?? "";
      const [found] = await sync.db.query("select 1 from users where workspace_id = $1 and id = $2", [workspace, id]);
      return found ? json(request, response, 200, { ok: true }, { "set-cookie": cookieFor(id) }) : json(request, response, 404, {});
    }
    if (url.pathname === "/api/bootstrap") {
      if (!userId) return json(request, response, 401, {});
      return json(request, response, 200, await sync.bootstrap({ id: userId, workspace }, url.searchParams.get("client") ?? ""));
    }
    if (!files || request.method !== "GET") return json(request, response, 404, {});
    let path = join(files, normalize(decodeURIComponent(url.pathname)));
    if (!path.startsWith(files)) return json(request, response, 404, {});
    if (!(await stat(path).then((s) => s.isFile(), () => false))) path = join(files, "index.html");
    response.writeHead(200, { "content-type": MIME[extname(path)] ?? "application/octet-stream", "cache-control": path.includes("/assets/") ? "public, max-age=31536000, immutable" : "no-cache" });
    pipeline(createReadStream(path), response, () => {});
  }

  const server = createServer((request, response) => {
    route(request, response).catch((error) => {
      console.error("http:", error);
      if (!response.headersSent) json(request, response, 500, {});
    });
  });

  const sockets = new WebSocketServer({ noServer: true, maxPayload });
  server.on("upgrade", (request, socket, head) => {
    const userId = signedIn(request);
    if (request.url !== "/sync" || !userId || !sameOrigin(request)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => {
      const early: string[] = [];
      let receive: (json: string) => void = (json) => early.push(json);
      ws.on("message", (data) => receive(String(data)));
      ws.on("error", () => ws.terminate());
      const connecting = sync.connect({ id: userId, workspace }, (text) => {
        if (ws.bufferedAmount > MAX_BUFFERED) ws.terminate();
        else ws.send(text);
      }, () => ws.close());
      ws.on("close", () => void connecting.then((connection) => connection.close()));
      connecting.then((connection) => {
        receive = (json) => connection.receive(json);
        early.forEach(receive);
      }, () => ws.close());
    });
  });
  return server;
}
