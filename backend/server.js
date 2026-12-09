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

const STUN = { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] };
let iceCache = { at: 0, servers: [STUN] };

// Video and voice go straight between the two browsers. Across different networks
// that often needs a TURN relay. Configure ONE of these on the host:
//   CLOUDFLARE_TURN_KEY_ID + CLOUDFLARE_TURN_API_TOKEN   (Cloudflare Realtime TURN)
//   METERED_DOMAIN + METERED_API_KEY                     (metered.ca)
//   TURN_URLS (comma list) + TURN_USERNAME + TURN_CREDENTIAL   (any TURN server)
async function loadIceServers() {
  const env = process.env;
  const servers = [STUN];
  try {
    if (env.CLOUDFLARE_TURN_KEY_ID && env.CLOUDFLARE_TURN_API_TOKEN) {
      const r = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${env.CLOUDFLARE_TURN_KEY_ID}/credentials/generate-ice-servers`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${env.CLOUDFLARE_TURN_API_TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({ ttl: 86400 }),
          signal: AbortSignal.timeout(4000),
        },
      );
      if (!r.ok) throw new Error(`Cloudflare TURN ${r.status}`);
      const { iceServers } = await r.json();
      // Cloudflare lists a STUN entry too; keep ours first and add the rest
      servers.push(...iceServers.filter((s) => !String(s.urls).includes("stun:")));
    } else if (env.METERED_DOMAIN && env.METERED_API_KEY) {
      const r = await fetch(
        `https://${env.METERED_DOMAIN}/api/v1/turn/credentials?apiKey=${encodeURIComponent(env.METERED_API_KEY)}`,
        { signal: AbortSignal.timeout(4000) },
      );
      if (!r.ok) throw new Error(`Metered TURN ${r.status}`);
      servers.push(...(await r.json()).filter((s) => !String(s.urls).includes("stun:")));
    } else if (env.TURN_URLS && env.TURN_USERNAME && env.TURN_CREDENTIAL) {
      servers.push({
        urls: env.TURN_URLS.split(",").map((u) => u.trim()).filter(Boolean),
        username: env.TURN_USERNAME,
        credential: env.TURN_CREDENTIAL,
      });
    }
  } catch (err) {
    console.error("Could not get TURN credentials:", err.message);
    return null;
  }
  return servers;
}

async function getIceServers() {
  if (Date.now() - iceCache.at < 30 * 60_000) return iceCache.servers;
  const servers = await loadIceServers();
  if (servers) iceCache = { at: Date.now(), servers };
  return iceCache.servers;
}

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

wss.on("connection", async (ws, url) => {
  const code = (url.searchParams.get("room") ?? "").toUpperCase();
  if (!ROOM_RE.test(code)) {
    ws.send(JSON.stringify({ type: "error", message: "Invalid room code" }));
    ws.close();
    return;
  }

  // The browser needs these before it starts the video call, so they go first.
  const iceServers = await getIceServers();
  if (ws.readyState !== 1) return;
  ws.send(JSON.stringify({ type: "ice", iceServers }));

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
  getIceServers().then((s) => console.log(s.length > 1 ? "TURN relay configured" : "No TURN configured (STUN only)"));
  console.log(PROXY ? `Proxying the page from ${FRONTEND.origin}` : "Page proxy off (production)");
  if (ALLOWED_ORIGINS.length) console.log("Allowed origins:", ALLOWED_ORIGINS.join(", "));
});
