"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { classify, palmCenter } from "@/lib/gesture";
import { PeerLink } from "@/lib/peer";

const MAX_BYTES = 10 * 1024 * 1024; // 10 MB per file
const ITEM = 150; // item size in px
const SEND_PANE_X = 0.7; // palm past 70% of YOUR video (right edge) + open hand = send
const SEND_X = SEND_PANE_X * 0.5; // the same line, in whole-stage coordinates
const FLICK = 1.3; // rightward video-widths per second that counts as a throw
const ROOM_RE = /^[A-Za-z0-9-]{3,32}$/;

function relayUrl(room) {
  // Deployed: set NEXT_PUBLIC_RELAY_URL to the relay's address. Only the host is
  // used, so wss://host, https://host or a mistyped scheme all work.
  const configured = process.env.NEXT_PUBLIC_RELAY_URL?.trim();
  if (configured) {
    const host = configured.replace(/^[a-z]*:\/\//i, "").replace(/\/+$/, "");
    const scheme = /^(localhost|127\.)/.test(host) ? "ws" : "wss";
    return `${scheme}://${host}/ws?room=${encodeURIComponent(room)}`;
  }

  const proto = window.location.protocol === "https:" ? "wss" : "ws";
  // Local: on :3004 the relay is a separate port. Anywhere else (e.g. through the
  // tunnel) the relay serves the page too, so it shares the same host.
  const base =
    window.location.port === "3004"
      ? `${proto}://${window.location.hostname}:3005`
      : `${proto}://${window.location.host}`;
  return `${base}/ws?room=${encodeURIComponent(room)}`;
}

const readAsDataUrl = (file) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

const formatSize = (bytes) =>
  bytes > 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;

const clamp01 = (n) => Math.min(1, Math.max(0, n));

export default function GestureShare() {
  const [room, setRoom] = useState("");
  const [status, setStatus] = useState("offline"); // offline | connecting | waiting | paired
  const [items, setItems] = useState([]);
  const [heldId, setHeldId] = useState(null);
  const [cam, setCam] = useState("off"); // off | loading | on | error
  const [gesture, setGesture] = useState("none");
  const [remoteLive, setRemoteLive] = useState(false);
  const [flights, setFlights] = useState([]);
  const [toast, setToast] = useState("");

  const wsRef = useRef(null);
  const peerRef = useRef(null);
  const clientIdRef = useRef("");
  const statusRef = useRef("offline");
  const itemsRef = useRef([]);
  const idRef = useRef(0);
  const toastTimer = useRef(null);
  const stageRef = useRef(null);
  const videoRef = useRef(null);
  const remoteVideoRef = useRef(null);
  const cursorRef = useRef(null);
  const streamRef = useRef(null);
  const landmarkerRef = useRef(null);
  const holdRef = useRef(null);
  const dragRef = useRef(null);
  const gestureRef = useRef("none");
  const itemEls = useRef(new Map());

  useEffect(() => {
    itemsRef.current = items;
  }, [items]);
  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  const notify = useCallback((message) => {
    setToast(message);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(""), 3500);
  }, []);

  const newId = () => `i${++idRef.current}`;

  /* ---------- files ---------- */

  const addFiles = useCallback(
    async (fileList) => {
      for (const file of Array.from(fileList)) {
        if (file.size > MAX_BYTES) {
          notify(`${file.name} is over 10 MB`);
          continue;
        }
        let url;
        try {
          url = await readAsDataUrl(file);
        } catch {
          notify(`Could not read ${file.name}`);
          continue;
        }
        const n = idRef.current;
        setItems((list) => [
          ...list,
          {
            id: newId(),
            name: file.name,
            mime: file.type || "application/octet-stream",
            size: file.size,
            url,
            x: 0.1 + (n % 3) * 0.13,
            y: 0.35 + (n % 3) * 0.14,
            mine: true,
          },
        ]);
      }
    },
    [notify],
  );

  const moveItem = useCallback((id, x, y) => {
    setItems((list) => list.map((i) => (i.id === id ? { ...i, x, y } : i)));
  }, []);

  const removeItem = useCallback((id) => {
    setItems((list) => list.filter((i) => i.id !== id));
  }, []);

  const sendItem = useCallback(
    (id, pos) => {
      const item = itemsRef.current.find((i) => i.id === id);
      if (!item) return false;
      const ws = wsRef.current;
      if (!ws || ws.readyState !== 1) {
        notify("Connect to a room first");
        return false;
      }
      if (statusRef.current !== "paired") {
        notify("Waiting for your friend to join this room");
        return false;
      }
      ws.send(
        JSON.stringify({
          type: "file",
          name: item.name,
          mime: item.mime,
          size: item.size,
          data: item.url,
        }),
      );
      removeItem(id);
      const origin = pos ?? { x: item.x, y: item.y };
      const rect = stageRef.current?.getBoundingClientRect();
      setFlights((list) => [
        ...list,
        { id: newId(), item: { ...item, ...origin }, dx: ((rect ? 0.75 - origin.x : 0.4) * (rect?.width ?? 800)) },
      ]);
      // send() returns immediately; the bytes are still uploading until the
      // socket's buffer drains, which can take a while on a slow connection.
      if (ws.bufferedAmount > 0) {
        notify(`Sending ${item.name}…`);
        const timer = setInterval(() => {
          if (ws.readyState !== 1 || ws.bufferedAmount === 0) {
            clearInterval(timer);
            notify(ws.readyState === 1 ? `Sent ${item.name}` : `Sending ${item.name} failed`);
          }
        }, 300);
      } else {
        notify(`Sent ${item.name}`);
      }
      return true;
    },
    [notify, removeItem],
  );

  const receive = useCallback(
    (msg) => {
      const data = typeof msg.data === "string" ? msg.data : "";
      const mime = typeof msg.mime === "string" ? msg.mime : "";
      if (!data.startsWith("data:") || data.length > MAX_BYTES * 1.5) return;
      const name = String(msg.name ?? "file").slice(0, 120);
      setItems((list) => [
        ...list,
        {
          id: newId(),
          name,
          mime,
          size: Number(msg.size) || 0,
          url: data,
          x: 0.25,
          y: 0.45,
          mine: false,
        },
      ]);
      notify(`Received ${name}`);
    },
    [notify],
  );

  /* ---------- friend's camera (WebRTC) ---------- */

  const ensurePeer = useCallback(() => {
    if (peerRef.current) return peerRef.current;
    const peer = new PeerLink({
      id: clientIdRef.current,
      send: (message) => {
        const ws = wsRef.current;
        if (ws && ws.readyState === 1) ws.send(JSON.stringify(message));
      },
      onRemoteStream: (stream) => {
        if (remoteVideoRef.current) remoteVideoRef.current.srcObject = stream;
      },
      onRemoteActive: setRemoteLive,
    });
    peer.setLocalStream(streamRef.current);
    peerRef.current = peer;
    return peer;
  }, []);

  const closePeer = useCallback(() => {
    peerRef.current?.close();
    peerRef.current = null;
    if (remoteVideoRef.current) remoteVideoRef.current.srcObject = null;
    setRemoteLive(false);
  }, []);

  /* ---------- relay connection ---------- */

  const disconnect = useCallback(() => {
    const ws = wsRef.current;
    wsRef.current = null;
    ws?.close();
    closePeer();
    setStatus("offline");
  }, [closePeer]);

  const connect = useCallback(() => {
    const code = room.trim().toUpperCase();
    if (!ROOM_RE.test(code)) {
      notify("Room code: 3-32 letters, numbers or dashes");
      return;
    }
    if (!clientIdRef.current) clientIdRef.current = Math.random().toString(36).slice(2, 12);
    wsRef.current?.close();
    closePeer();
    setStatus("connecting");
    const ws = new WebSocket(relayUrl(code));
    wsRef.current = ws;
    ws.onopen = () => setStatus("waiting");
    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === "presence") {
        setStatus(msg.peers > 1 ? "paired" : "waiting");
        if (msg.peers > 1) ensurePeer();
        else closePeer();
      } else if (msg.type === "signal") ensurePeer().handleSignal(msg);
      else if (msg.type === "error") notify(String(msg.message));
      else if (msg.type === "file") receive(msg);
    };
    ws.onclose = () => {
      if (wsRef.current === ws) {
        wsRef.current = null;
        closePeer();
        setStatus("offline");
      }
    };
    ws.onerror = () => notify("Cannot reach the relay. Is the backend running on port 3005?");
  }, [room, notify, receive, ensurePeer, closePeer]);

  useEffect(
    () => () => {
      wsRef.current?.close();
      peerRef.current?.close();
    },
    [],
  );

  /* ---------- camera + hand tracking ---------- */

  const stopCamera = useCallback(() => {
    peerRef.current?.setLocalStream(null);
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    landmarkerRef.current?.close();
    landmarkerRef.current = null;
    holdRef.current = null;
    setHeldId(null);
    setCam("off");
    setGesture("none");
  }, []);

  const startCamera = useCallback(async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      setCam("error");
      notify("Camera needs https:// or localhost. Use the tunnel link.");
      return;
    }
    setCam("loading");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: 640, height: 480, facingMode: "user" },
        audio: false,
      });
      streamRef.current = stream;
      peerRef.current?.setLocalStream(stream); // friend sees you right away
      const video = videoRef.current;
      video.srcObject = stream;
      await video.play();

      const { FilesetResolver, HandLandmarker } = await import("@mediapipe/tasks-vision");
      const fileset = await FilesetResolver.forVisionTasks("/mediapipe");
      landmarkerRef.current = await HandLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: "/models/hand_landmarker.task", delegate: "GPU" },
        runningMode: "VIDEO",
        numHands: 1,
      });
      setCam("on");
    } catch (err) {
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      setCam("error");
      notify(err?.name === "NotAllowedError" ? "Camera permission denied" : "Could not start the camera");
    }
  }, [notify]);

  useEffect(() => () => stopCamera(), [stopCamera]);

  useEffect(() => {
    if (cam !== "on") return;
    const video = videoRef.current;
    if (!video) return;

    const useFrameCallback = typeof video.requestVideoFrameCallback === "function";
    let stopped = false;
    let handle = 0;
    let lastTime = -1;
    let lastStamp = 0;
    let fist = 0;
    let open = 0;
    let missing = 0;
    let smooth = null; // palm in camera-frame coordinates (0..1, mirrored)
    let holdPos = null;
    const trail = [];

    const release = (send) => {
      const id = holdRef.current;
      const pos = holdPos;
      holdRef.current = null;
      holdPos = null;
      setHeldId(null);
      if (!id || !pos) return;
      if (send) sendItem(id, pos);
      else moveItem(id, pos.x, pos.y);
    };

    function schedule() {
      handle = useFrameCallback
        ? video.requestVideoFrameCallback(onFrame)
        : requestAnimationFrame(onFrame);
    }

    function onFrame() {
      if (stopped) return;
      schedule();
      const landmarker = landmarkerRef.current;
      const stage = stageRef.current;
      const cursor = cursorRef.current;
      if (!landmarker || !stage || !cursor) return;
      if (video.readyState < 2 || video.currentTime === lastTime) return;
      lastTime = video.currentTime;

      const hand = landmarker.detectForVideo(video, performance.now()).landmarks?.[0];

      if (!hand) {
        missing++;
        cursor.style.opacity = "0";
        if (gestureRef.current !== "none") {
          gestureRef.current = "none";
          setGesture("none");
        }
        if (missing > 12 && holdRef.current) release(false);
        return;
      }
      missing = 0;

      // Smoothing that eases off as you move: steady hands are de-jittered,
      // fast hands are followed almost 1:1 so the dot does not lag behind.
      const raw = palmCenter(hand);
      const now = performance.now();
      if (!smooth) {
        smooth = raw;
      } else {
        const dt = Math.max((now - lastStamp) / 1000, 0.001);
        const speed = Math.hypot(raw.x - smooth.x, raw.y - smooth.y) / dt;
        const alpha = Math.min(1, 0.4 + speed * 1.2);
        smooth = { x: smooth.x + (raw.x - smooth.x) * alpha, y: smooth.y + (raw.y - smooth.y) * alpha };
      }
      lastStamp = now;
      trail.push({ t: now, x: smooth.x, y: smooth.y });
      while (trail.length > 1 && now - trail[0].t > 220) trail.shift();

      const g = classify(hand);
      if (g === "fist") {
        fist++;
        open = 0;
      } else if (g === "open") {
        open++;
        fist = 0;
      } else {
        fist = 0;
        open = 0;
      }
      if (gestureRef.current !== g) {
        gestureRef.current = g;
        setGesture(g);
      }

      // Your video fills the LEFT half of the stage, so the palm's place in the
      // camera frame maps onto that half: the dot sits right on your palm.
      const sx = smooth.x * 0.5;
      const sy = smooth.y;
      const { width, height } = stage.getBoundingClientRect();
      cursor.style.opacity = "1";
      cursor.style.transform = `translate(${sx * width}px, ${sy * height}px)`;

      if (!holdRef.current) {
        if (fist >= 3) {
          const reach = ITEM / 2 + 25;
          const hit = [...itemsRef.current].reverse().find(
            (i) =>
              Math.abs(i.x * width - sx * width) < reach &&
              Math.abs(i.y * height - sy * height) < reach,
          );
          if (hit) {
            holdRef.current = hit.id;
            setHeldId(hit.id);
          }
        }
        return;
      }

      // The held file is moved straight on the page (no React render per frame).
      holdPos = { x: sx, y: sy };
      const el = itemEls.current.get(holdRef.current);
      if (el) {
        el.style.left = `${sx * 100}%`;
        el.style.top = `${sy * 100}%`;
      }

      if (open >= 3) {
        const first = trail[0];
        const last = trail[trail.length - 1];
        const seconds = Math.max((last.t - first.t) / 1000, 0.05);
        const rightward = (last.x - first.x) / seconds;
        release(smooth.x > SEND_PANE_X || rightward > FLICK);
      }
    }

    schedule();
    return () => {
      stopped = true;
      if (useFrameCallback) video.cancelVideoFrameCallback(handle);
      else cancelAnimationFrame(handle);
    };
  }, [cam, moveItem, sendItem]);

  /* ---------- mouse / touch fallback ---------- */

  const stagePoint = (event) => {
    const rect = stageRef.current.getBoundingClientRect();
    return {
      x: clamp01((event.clientX - rect.left) / rect.width),
      y: clamp01((event.clientY - rect.top) / rect.height),
    };
  };

  const onItemPointerDown = (event, id) => {
    if (event.target.closest("button, a")) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = id;
    setHeldId(id);
  };
  const onStagePointerMove = (event) => {
    if (!dragRef.current) return;
    const { x, y } = stagePoint(event);
    moveItem(dragRef.current, x, y);
  };
  const onStagePointerUp = (event) => {
    const id = dragRef.current;
    if (!id) return;
    dragRef.current = null;
    setHeldId(null);
    if (stagePoint(event).x > SEND_X) sendItem(id);
  };

  /* ---------- render ---------- */

  const statusText = {
    offline: "Not connected",
    connecting: "Connecting…",
    waiting: "Connected - waiting for your friend",
    paired: "Friend connected - ready to throw",
  }[status];

  return (
    <div className="app">
      <header>
        <h1>Gesture Share</h1>
        <p>
          You are on the left, your friend is on the right. Grab a file with your fist, take it to
          the right edge of your video and open your hand: it flies to your friend&apos;s screen.
        </p>
      </header>

      <section className="controls">
        <div className="group">
          <input
            value={room}
            onChange={(e) => setRoom(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && connect()}
            placeholder="Room code"
            aria-label="Room code"
            maxLength={32}
          />
          <button
            onClick={() => setRoom(Math.random().toString(36).slice(2, 6).toUpperCase())}
            type="button"
          >
            New code
          </button>
          {status === "offline" ? (
            <button className="primary" onClick={connect} type="button">
              Connect
            </button>
          ) : (
            <button onClick={disconnect} type="button">
              Disconnect
            </button>
          )}
          <span className={`pill ${status}`}>{statusText}</span>
        </div>

        <div className="group">
          <label className="button primary">
            Add files
            <input
              type="file"
              multiple
              hidden
              onChange={(e) => {
                addFiles(e.target.files);
                e.target.value = "";
              }}
            />
          </label>
          {cam === "on" ? (
            <button onClick={stopCamera} type="button">
              Stop camera
            </button>
          ) : (
            <button onClick={startCamera} disabled={cam === "loading"} type="button">
              {cam === "loading" ? "Starting camera…" : "Start camera"}
            </button>
          )}
          <span className={`pill gesture ${gesture}`}>
            {cam === "on"
              ? { fist: "✊ Fist - grabbing", open: "🖐 Open hand", other: "Hand seen", none: "No hand" }[gesture]
              : "Camera off"}
          </span>
        </div>
      </section>

      <div
        className="stage"
        ref={stageRef}
        onPointerMove={onStagePointerMove}
        onPointerUp={onStagePointerUp}
        onPointerCancel={onStagePointerUp}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          addFiles(e.dataTransfer.files);
        }}
      >
        <div className="pane">
          <video ref={videoRef} className={`mine ${cam === "on" ? "show" : ""}`} playsInline muted />
          <span className="tag">You</span>
          {cam !== "on" && <p className="placeholder">Your camera is off. Press “Start camera”.</p>}
          {items.length === 0 && (
            <p className="empty">Drop files here or press “Add files”. Images, GIFs, stickers, PDFs - up to 10 MB.</p>
          )}
        </div>

        <div className="pane">
          <video ref={remoteVideoRef} className={remoteLive ? "show" : ""} playsInline autoPlay muted />
          <span className="tag friend">Friend</span>
          {!remoteLive && (
            <p className="placeholder">
              {status === "paired"
                ? "Waiting for your friend's camera…"
                : "Your friend's camera appears here"}
            </p>
          )}
        </div>

        <div className="divider" />
        {heldId && <div className="sendhint">Release to send →</div>}

        {items.map((item) => (
          <Item
            key={item.id}
            item={item}
            held={heldId === item.id}
            elRef={(el) => {
              if (el) itemEls.current.set(item.id, el);
              else itemEls.current.delete(item.id);
            }}
            onPointerDown={(e) => onItemPointerDown(e, item.id)}
            onSend={() => sendItem(item.id)}
            onRemove={() => removeItem(item.id)}
          />
        ))}

        {flights.map((f) => (
          <div
            key={f.id}
            className="flight"
            style={{ left: `${f.item.x * 100}%`, top: `${f.item.y * 100}%`, width: ITEM, height: ITEM, "--dx": `${f.dx}px` }}
            onAnimationEnd={() => setFlights((list) => list.filter((x) => x.id !== f.id))}
          >
            <Preview item={f.item} />
          </div>
        ))}

        <div className="cursor" ref={cursorRef} />
      </div>

      <ul className="help">
        <li>✊ <b>Fist</b> over a file to grab it. It follows your hand.</li>
        <li>🖐 Take it to the <b>right edge of your video</b> (the blue strip appears) and <b>open your hand</b>, or flick it to the right, to send it. Open your hand anywhere else to just drop it.</li>
        <li>You can also drag with the mouse, or press Send on a file.</li>
      </ul>

      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  );
}

function Preview({ item }) {
  const isImage = item.mime.startsWith("image/") && item.url.startsWith("data:image/");
  const ext = (item.name.split(".").pop() || "file").slice(0, 5).toUpperCase();
  return (
    <div className="preview">
      {isImage ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={item.url} alt={item.name} draggable={false} />
      ) : (
        <div className="file">{ext}</div>
      )}
    </div>
  );
}

function Item({ item, held, elRef, onPointerDown, onSend, onRemove }) {
  return (
    <div
      ref={elRef}
      className={`item ${held ? "held" : ""} ${item.mine ? "" : "arrived"}`}
      style={{ left: `${item.x * 100}%`, top: `${item.y * 100}%`, width: ITEM, height: ITEM }}
      onPointerDown={onPointerDown}
    >
      <Preview item={item} />
      <div className="meta" title={item.name}>
        <span className="name">{item.name}</span>
        <span className="size">{formatSize(item.size)}</span>
      </div>
      <div className="actions">
        <button onClick={onSend} type="button">Send</button>
        {!item.mine && (
          <a className="button" href={item.url} download={item.name}>Save</a>
        )}
        <button onClick={onRemove} type="button" aria-label="Remove">✕</button>
      </div>
    </div>
  );
}
