// Gesture Share relay.
//
//  - /ws?room=CODE   WebSocket. Everything one client sends is passed to the
//                    other client(s) in the same room. Nothing is stored.
//  - everything else is proxied to the Next.js frontend, so that ONE tunnel
//    pointed at this port serves both the page (HTTPS, needed for the camera)
//    and the relay.
import http from "node:http";
import { WebSocketServer } from "ws";

const PORT = Number(process.env.PORT ?? 3005);
// Locally the relay also proxies the page (so one tunnel serves everything).
// In production the page lives elsewhere (Vercel), so the proxy is off unless
// FRONTEND_URL is set explicitly.
const PROXY = Boolean(process.env.FRONTEND_URL) || process.env.NODE_ENV !== "production";
const FRONTEND = new URL(process.env.FRONTEND_URL ?? "http://127.0.0.1:3004");
// Optional comma-separated list of page origins allowed to open a WebSocket,
// e.g. https://gesture-share.vercel.app  ("*" allows any site; empty = no check)
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? "")
  .split(",")
  .map((o) => o.trim().replace(/\/+$/, ""))
  .filter(Boolean);
const MAX_PAYLOAD = 16 * 1024 * 1024; // a 10 MB file is ~13.4 MB as base64
const MAX_PEERS = 2;
const ROOM_RE = /^[A-Za-z0-9-]{3,32}$/;

/** @type {Map<string, Set<import("ws").WebSocket>>} */
const rooms = new Map();

const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }

  if (!PROXY) {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("Gesture Share relay is running.\n");
    return;
  }

  const upstream = http.request(
    {
      hostname: FRONTEND.hostname,
      port: FRONTEND.port,
      path: req.url,
      method: req.method,
      headers: req.headers,
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );
  upstream.on("error", () => {
    res.writeHead(502, { "content-type": "text/plain" });
    res.end(`Frontend is not running on ${FRONTEND.host}. Start it first.`);
  });
  req.pipe(upstream);
});

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url ?? "/", "http://relay");
  if (url.pathname !== "/ws") {
    socket.destroy();
    return;
  }
  const origin = req.headers.origin;
  const anyOrigin = ALLOWED_ORIGINS.includes("*");
  if (ALLOWED_ORIGINS.length && !anyOrigin && !(origin && ALLOWED_ORIGINS.includes(origin))) {
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, url));
});

function broadcastPresence(room) {
  const msg = JSON.stringify({ type: "presence", peers: room.size });
  for (const peer of room) if (peer.readyState === 1) peer.send(msg);
}

wss.on("connection", (ws, url) => {
  const code = (url.searchParams.get("room") ?? "").toUpperCase();
  if (!ROOM_RE.test(code)) {
    ws.send(JSON.stringify({ type: "error", message: "Invalid room code" }));
    ws.close();
    return;
  }

  const room = rooms.get(code) ?? new Set();
  if (room.size >= MAX_PEERS) {
    ws.send(JSON.stringify({ type: "error", message: "Room is full" }));
    ws.close();
    return;
  }
  room.add(ws);
  rooms.set(code, room);
  broadcastPresence(room);

  ws.isAlive = true;
  ws.on("pong", () => (ws.isAlive = true));

  ws.on("message", (data, isBinary) => {
    for (const peer of room) {
      if (peer !== ws && peer.readyState === 1) peer.send(data, { binary: isBinary });
    }
  });

  ws.on("close", () => {
    room.delete(ws);
    if (room.size === 0) rooms.delete(code);
    else broadcastPresence(room);
  });
});

// Drop connections that went away without saying goodbye.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30_000).unref();

server.listen(PORT, () => {
  console.log(`Relay listening on http://localhost:${PORT}  (ws path: /ws)`);
  console.log(PROXY ? `Proxying the page from ${FRONTEND.origin}` : "Page proxy off (production)");
  if (ALLOWED_ORIGINS.length) console.log("Allowed origins:", ALLOWED_ORIGINS.join(", "));
});
