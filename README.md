# Gesture Share

Upload a file, grab it with your fist, open your hand over the throw zone, and it
appears on your friend's screen. Hand tracking runs in the browser (MediaPipe) and
never leaves your machine. A tiny relay passes the file to the other browser and
stores nothing.

```
gesture-share/
  frontend/   Next.js app, port 3004 (page, webcam, hand tracking)
  backend/    Node relay, port 3005 (WebSocket at /ws, also proxies the page)
```

## Run it (Node 22)

```bash
# terminal 1 - frontend (production build so it can be shared)
cd frontend && nvm use && npm install && npm run build && npm start

# terminal 2 - relay
cd backend && npm install && npm start
```

Open http://localhost:3004 (or http://localhost:3005, same page).

## Share with a friend in another place

Browsers only allow the camera on `localhost` or HTTPS, so expose port **3005**
(it serves both the page and the relay) through a tunnel:

```bash
brew install cloudflared
cloudflared tunnel --url http://localhost:3005
```

Send the `https://....trycloudflare.com` link to your friend. Both of you open it,
type the same room code, press Connect, then Start camera.

Same Wi-Fi only? Your friend can use `http://<your-ip>:3004` to receive and use the
mouse, but the camera will not work over plain http, so use the tunnel for gestures.

## Deploy (permanent link, no tunnel)

The page goes on **Vercel**; the WebSocket relay goes on **Render** (Vercel cannot
keep WebSocket connections open).

1. **Relay on Render:** New > Blueprint > pick this repo. `render.yaml` sets it up.
   Note the URL it gets, e.g. `https://gesture-share-relay.onrender.com`.
2. **Page on Vercel:** Add New > Project > import this repo, set **Root Directory**
   to `frontend`, and add the environment variable
   `NEXT_PUBLIC_RELAY_URL` = `wss://gesture-share-relay.onrender.com`. Deploy.
3. **Lock the relay to your site:** in Render, set `ALLOWED_ORIGINS` to your Vercel URL
   (e.g. `https://gesture-share.vercel.app`) and redeploy.

Render's free tier sleeps when idle, so the first connection after a quiet period
can take about 30 seconds.

## How it looks

Split screen: **your camera on the left, your friend's live camera on the right**.
Pressing Start camera also turns on your microphone, so you can talk like a call
(use headphones to avoid echo). Use the Mute button to switch your mic off.
Your friend sees the same, with themselves on the left and you on the right.

## Gestures

| Gesture | Action |
|---|---|
| Fist over a file | Grab it (it follows your hand) |
| Move it to the right half (your friend's camera) and open your hand, or flick fast | Send it. It lands on your friend's screen |
| Open hand on your own side | Drop it in place |

Mouse fallback: drag a file onto the right half, or press Send.

## Limits

10 MB per file, 2 people per room.

## Video and voice across different networks (TURN)

Camera and voice go browser-to-browser (WebRTC). The relay only sets the call
up. When you and your friend are on different networks (home Wi-Fi vs mobile
data, office, etc.) a direct path often can't be found, and a **TURN server**
must relay the media. Without one you will see "Your two networks can't connect
directly" in the friend's pane. File sending still works, because files go
through the relay.

Set it up once, on the relay (Render > gesture-share-relay > Environment):

**Option A: metered.ca (free tier, simplest)**
1. Sign up at https://www.metered.ca and create an app. Note the app domain
   (like `yourapp.metered.live`) and an API key.
2. Add `METERED_DOMAIN` = that domain and `METERED_API_KEY` = the key.

**Option B: Cloudflare Realtime TURN**
Create a TURN key in the Cloudflare dashboard, then add `CLOUDFLARE_TURN_KEY_ID`
and `CLOUDFLARE_TURN_API_TOKEN`.

**Option C: your own TURN server (e.g. coturn)**
Add `TURN_URLS` (comma list), `TURN_USERNAME` and `TURN_CREDENTIAL`.

Save, let Render redeploy, and both of you reload the page. The relay hands the
TURN credentials to the browsers when they connect; the log line "TURN relay
configured" confirms it is active.
