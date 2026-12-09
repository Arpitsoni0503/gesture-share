"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { classify, fingertip, palmCenter, videoToPane } from "@/lib/gesture";
import { PeerLink } from "@/lib/peer";

const MAX_BYTES = 10 * 1024 * 1024; // 10 MB per file
const ITEM_WIDE = 165; // card size in px, side-by-side layout
const ITEM_NARROW = 132; // card size in px, stacked layout (phones)
const DWELL_MS = 700; // hold your fingertip on a button this long to press it
const SEND_PANE = 0.7; // hand past 70% of YOUR video, toward your friend, + open hand = send
const SEND_AT = SEND_PANE * 0.5; // the same line, in whole-stage coordinates
const FLICK = 1.3; // video-sizes per second toward your friend that counts as a throw

// Side by side ("row"): you left, friend right. On phones ("col"): you on top, friend
// below. Keep this query in step with how the stage is laid out in the CSS.
const NARROW_QUERY = "(max-width: 720px)";
const subscribeNarrow = (callback) => {
  const media = window.matchMedia(NARROW_QUERY);
  media.addEventListener("change", callback);
  return () => media.removeEventListener("change", callback);
};
const getNarrow = () => window.matchMedia(NARROW_QUERY).matches;
const getNarrowOnServer = () => false;
// The axis that points toward your friend: x in "row", y in "col".
const along = (layout, p) => (layout === "col" ? p.y : p.x);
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

const TEXT_EXT = /\.(txt|md|markdown|json|csv|log|xml|yml|yaml|js|mjs|ts|tsx|jsx|css|html|py|java|c|cpp|go|rs|sh|sql|env|ini|toml)$/i;

// How a file can be shown. Text is only ever shown as plain text (never run as
// HTML), and anything unknown just offers Download.
function viewKind(item) {
  if (item.mime.startsWith("image/") && item.url.startsWith("data:image/")) return "image";
  if (item.mime === "application/pdf") return "pdf";
  if (item.mime.startsWith("video/")) return "video";
  if (item.mime.startsWith("audio/")) return "audio";
  if (item.mime.startsWith("text/") || item.mime === "application/json" || TEXT_EXT.test(item.name)) return "text";
  return "none";
}

export default function GestureShare() {
  const [room, setRoom] = useState("");
  const [status, setStatus] = useState("offline"); // offline | connecting | waiting | paired
  const [items, setItems] = useState([]);
  const [heldId, setHeldId] = useState(null);
  const [cam, setCam] = useState("off"); // off | loading | on | error
  const [link, setLink] = useState("connecting"); // video link: connecting | connected | failed
  const [mic, setMic] = useState("none"); // none | on | muted
  const [gesture, setGesture] = useState("none");
  const [remoteLive, setRemoteLive] = useState(false);
  const [flights, setFlights] = useState([]);
  const [viewer, setViewer] = useState(null);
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
  const remoteAudioRef = useRef(null);
  const iceRef = useRef(null);
  const cursorRef = useRef(null);
  const streamRef = useRef(null);
  const landmarkerRef = useRef(null);
  const holdRef = useRef(null);
  const dragRef = useRef(null);
  const gestureRef = useRef("none");
  const itemEls = useRef(new Map());
  const blobRef = useRef(null);
  const narrow = useSyncExternalStore(subscribeNarrow, getNarrow, getNarrowOnServer);
  const layoutRef = useRef("row");
  const itemSizeRef = useRef(ITEM_WIDE);
  const itemSize = narrow ? ITEM_NARROW : ITEM_WIDE;

  useEffect(() => {
    itemsRef.current = items;
  }, [items]);
  useEffect(() => {
    layoutRef.current = narrow ? "col" : "row";
    itemSizeRef.current = narrow ? ITEM_NARROW : ITEM_WIDE;
  }, [narrow]);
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
            x: layoutRef.current === "col" ? 0.25 + (n % 3) * 0.25 : 0.1 + (n % 3) * 0.13,
            y: layoutRef.current === "col" ? 0.2 + (n % 2) * 0.1 : 0.35 + (n % 3) * 0.14,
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

  const saveItem = useCallback((item) => {
    const link = document.createElement("a");
    link.href = item.url;
    link.download = item.name;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }, []);

  const closeViewer = useCallback(() => {
    if (blobRef.current) {
      URL.revokeObjectURL(blobRef.current);
      blobRef.current = null;
    }
    setViewer(null);
  }, []);

  const openViewer = useCallback(
    async (item) => {
      const kind = viewKind(item);
      if (blobRef.current) {
        URL.revokeObjectURL(blobRef.current);
        blobRef.current = null;
      }
      if (kind === "image") return setViewer({ item, kind, src: item.url });
      if (kind === "none") return setViewer({ item, kind });
      try {
        const blob = await (await fetch(item.url)).blob();
        if (kind === "text") {
          const LIMIT = 500_000;
          return setViewer({ item, kind, text: await blob.slice(0, LIMIT).text(), truncated: blob.size > LIMIT });
        }
        const type = kind === "pdf" ? "application/pdf" : item.mime;
        blobRef.current = URL.createObjectURL(new Blob([blob], { type }));
        setViewer({ item, kind, src: blobRef.current });
      } catch {
        notify("Could not open that file");
      }
    },
    [notify],
  );

  useEffect(() => {
    if (!viewer) return;
    const onKey = (e) => e.key === "Escape" && closeViewer();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [viewer, closeViewer]);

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
      const col = layoutRef.current === "col";
      const dx = !col && rect ? (0.75 - origin.x) * rect.width : 0;
      const dy = col && rect ? (0.75 - origin.y) * rect.height : 0;
      setFlights((list) => [...list, { id: newId(), item: { ...item, ...origin }, dx, dy }]);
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
          x: layoutRef.current === "col" ? 0.5 : 0.25,
          y: layoutRef.current === "col" ? 0.22 : 0.45,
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
      onLinkState: setLink,
      iceServers: iceRef.current,
      onRemoteAudio: (stream) => {
        const el = remoteAudioRef.current;
        if (!el) return;
        el.srcObject = stream;
        el.play().catch(() => {}); // blocked until the user taps; the next click retries
      },
    });
    peer.setLocalStream(streamRef.current);
    peerRef.current = peer;
    return peer;
  }, []);

  const closePeer = useCallback(() => {
    peerRef.current?.close();
    peerRef.current = null;
    if (remoteVideoRef.current) remoteVideoRef.current.srcObject = null;
    if (remoteAudioRef.current) remoteAudioRef.current.srcObject = null;
    setRemoteLive(false);
    setLink("connecting");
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
      if (msg.type === "ice") iceRef.current = msg.iceServers;
      else if (msg.type === "presence") {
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
    setMic("none");
    setGesture("none");
  }, []);

  const toggleMic = useCallback(() => {
    const track = streamRef.current?.getAudioTracks()[0];
    if (!track) return;
    track.enabled = !track.enabled;
    setMic(track.enabled ? "on" : "muted");
    remoteAudioRef.current?.play().catch(() => {});
  }, []);

  const startCamera = useCallback(async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      setCam("error");
      notify("Camera needs https:// or localhost. Use the tunnel link.");
      return;
    }
    setCam("loading");
    try {
      const videoOpts = { width: 640, height: 480, facingMode: "user" };
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: videoOpts,
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
      } catch (err) {
        // no usable microphone: carry on with video only (throws again if the camera is the problem)
        stream = await navigator.mediaDevices.getUserMedia({ video: videoOpts, audio: false });
        notify("Microphone unavailable - the call has video only");
      }
      setMic(stream.getAudioTracks().length ? "on" : "none");
      streamRef.current = stream;
      peerRef.current?.setLocalStream(stream); // friend sees you right away
      const video = videoRef.current;
      video.srcObject = stream;
      await video.play();

      const { FilesetResolver, HandLandmarker } = await import("@mediapipe/tasks-vision");
      const fileset = await FilesetResolver.forVisionTasks("/mediapipe");
      const options = (delegate) => ({
        baseOptions: { modelAssetPath: "/models/hand_landmarker.task", delegate },
        runningMode: "VIDEO",
        numHands: 1,
      });
      try {
        landmarkerRef.current = await HandLandmarker.createFromOptions(fileset, options("GPU"));
      } catch {
        // some phones cannot run the GPU path; the CPU one is slower but works
        landmarkerRef.current = await HandLandmarker.createFromOptions(fileset, options("CPU"));
      }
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
    let point = 0;
    let missing = 0;
    let mode = "hand"; // "hand": palm moves files | "point": fingertip presses buttons
    let smooth = null; // tracked point in camera-frame coordinates (0..1, mirrored)
    let holdPos = null;
    let dwellEl = null;
    let dwellStart = 0;
    let dwellDone = false;
    const trail = [];

    const release = (send) => {
      const id = holdRef.current;
      const pos = holdPos;
      holdRef.current = null;
      holdPos = null;
      setHeldId(null);
      if (!id || !pos) return;
      // If sending is not possible (friend not connected), put the file back on
      // your own side instead of leaving it stuck on the line.
      if (send && sendItem(id, pos)) return;
      const col = layoutRef.current === "col";
      moveItem(id, send && !col ? Math.min(pos.x, 0.3) : pos.x, send && col ? Math.min(pos.y, 0.3) : pos.y);
    };

    const clearDwell = () => {
      if (dwellEl) {
        dwellEl.classList.remove("hot");
        dwellEl.style.removeProperty("--dwell");
      }
      dwellEl = null;
      dwellDone = false;
    };

    // Fingertip hovering a Send / Save / remove button: fill it up, then press it.
    const hoverStep = (stage, px, py, now) => {
      const pad = 10;
      const target =
        [...(stage.querySelector(".viewer") ?? stage).querySelectorAll("[data-act]")].find((el) => {
          const r = el.getBoundingClientRect();
          return px >= r.left - pad && px <= r.right + pad && py >= r.top - pad && py <= r.bottom + pad;
        }) ?? null;

      if (target !== dwellEl) {
        clearDwell();
        dwellEl = target;
        dwellStart = now;
        target?.classList.add("hot");
        return;
      }
      if (!target || dwellDone) return;
      const progress = Math.min(1, (now - dwellStart) / DWELL_MS);
      target.style.setProperty("--dwell", `${progress * 100}%`);
      if (progress >= 1) {
        dwellDone = true; // must leave the button before it can fire again
        target.click();
      }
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
        clearDwell();
        if (gestureRef.current !== "none") {
          gestureRef.current = "none";
          setGesture("none");
        }
        if (holdRef.current) {
          // Hand left the picture at the right edge while holding a file: that
          // is a throw. Anywhere else, give it a moment, then just drop it.
          if (missing > 4 && holdPos && along(layoutRef.current, holdPos) >= SEND_AT) release(true);
          else if (missing > 12) release(false);
        }
        return;
      }
      missing = 0;

      const g = classify(hand);
      if (g === "fist") {
        fist++;
        open = 0;
        point = 0;
      } else if (g === "open") {
        open++;
        fist = 0;
        point = 0;
      } else if (g === "point") {
        point++;
        fist = 0;
        open = 0;
      } else {
        fist = 0;
        open = 0;
        point = 0;
      }
      if (gestureRef.current !== g) {
        gestureRef.current = g;
        setGesture(g);
      }

      // Pointing with the index finger switches the dot to the fingertip.
      const nextMode = point >= 3 ? "point" : "hand";
      if (nextMode !== mode) {
        mode = nextMode;
        smooth = null;
        trail.length = 0;
        cursor.classList.toggle("point", mode === "point");
      }

      // Smoothing that eases off as you move: steady hands are de-jittered,
      // fast hands are followed almost 1:1 so the dot does not lag behind.
      const raw = mode === "point" ? fingertip(hand) : palmCenter(hand);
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

      // Where that is on screen. The video is shown with object-fit: cover inside
      // YOUR pane (left half, or top half on phones), so map the camera frame onto
      // what is really visible: the dot then sits right on your hand.
      const rect = stage.getBoundingClientRect();
      const { width, height } = rect;
      const col = layoutRef.current === "col";
      const pane = videoToPane(
        smooth,
        video.videoWidth || 640,
        video.videoHeight || 480,
        col ? width : width / 2,
        col ? height / 2 : height,
      );
      trail.push({ t: now, x: pane.x, y: pane.y });
      while (trail.length > 1 && now - trail[0].t > 220) trail.shift();
      const sx = col ? pane.x : pane.x * 0.5;
      const sy = col ? pane.y * 0.5 : pane.y;
      cursor.style.opacity = "1";
      cursor.style.transform = `translate(${sx * width}px, ${sy * height}px)`;

      if (mode === "point") {
        if (holdRef.current) release(false); // let go of the file where it is
        hoverStep(stage, rect.left + sx * width, rect.top + sy * height, now);
        return;
      }
      clearDwell();

      if (!holdRef.current) {
        if (fist >= 3) {
          const reach = itemSizeRef.current / 2 + 25;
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

      // The file touches the middle line: send it, no matter what the hand is doing.
      const half = itemSizeRef.current / 2;
      const touching = col ? sy * height + half >= height / 2 : sx * width + half >= width / 2;
      if (touching) {
        release(true);
        return;
      }

      if (open >= 3) {
        const first = trail[0];
        const last = trail[trail.length - 1];
        const seconds = Math.max((last.t - first.t) / 1000, 0.05);
        const axis = col ? "y" : "x";
        const toward = (last[axis] - first[axis]) / seconds;
        release(pane[axis] > SEND_PANE || toward > FLICK);
      }
    }

    schedule();
    return () => {
      stopped = true;
      clearDwell();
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
    const { x, y } = stagePoint(event);
    const col = layoutRef.current === "col";
    if ((col ? y : x) > SEND_AT && !sendItem(id)) {
      moveItem(id, col ? x : Math.min(x, 0.3), col ? Math.min(y, 0.3) : y);
    }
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
          {narrow ? "You are on top, your friend is below." : "You are on the left, your friend is on the right."}{" "}
          Grab a file with your fist, take it to the {narrow ? "bottom" : "right"} edge of your video and
          open your hand: it flies to your friend&apos;s screen.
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
          {cam === "on" && mic !== "none" && (
            <button onClick={toggleMic} type="button" className={mic === "muted" ? "danger" : ""}>
              {mic === "muted" ? "🔇 Unmute" : "🎙 Mute"}
            </button>
          )}
          <span className={`pill gesture ${gesture}`}>
            {cam === "on"
              ? { fist: "✊ Fist - grabbing", open: "🖐 Open hand", point: "☝️ Pointing", other: "Hand seen", none: "No hand" }[gesture]
              : "Camera off"}
          </span>
        </div>
      </section>

      <div
        className={`stage ${narrow ? "col" : ""}`}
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
          <audio ref={remoteAudioRef} autoPlay />
          <span className="tag friend">Friend</span>
          {!remoteLive && (
            <p className="placeholder">
              {status === "paired" && link === "failed"
                ? "Your two networks can't connect directly. The host needs to set up a TURN server (see README)."
                : status === "paired"
                ? "Waiting for your friend's camera…"
                : "Your friend's camera appears here"}
            </p>
          )}
        </div>

        <div className="divider" />
        {heldId && <div className="sendhint">Send zone {narrow ? "↓" : "→"}</div>}

        {items.map((item) => (
          <Item
            key={item.id}
            item={item}
            held={heldId === item.id}
            size={itemSize}
            elRef={(el) => {
              if (el) itemEls.current.set(item.id, el);
              else itemEls.current.delete(item.id);
            }}
            onPointerDown={(e) => onItemPointerDown(e, item.id)}
            onView={() => openViewer(item)}
            onDownload={() => saveItem(item)}
            onRemove={() => removeItem(item.id)}
          />
        ))}

        {viewer && (
          <div className="viewer" onPointerDown={(e) => e.stopPropagation()}>
            <div className="viewer-bar">
              {/* Buttons first: your hand can only reach your own half of the screen */}
              <button data-act="close" onClick={closeViewer} type="button">✕ Close</button>
              <button data-act="download" onClick={() => saveItem(viewer.item)} type="button">Download</button>
              <span className="viewer-name" title={viewer.item.name}>{viewer.item.name}</span>
              <span className="size">{formatSize(viewer.item.size)}</span>
            </div>
            <div className="viewer-body">
              {viewer.kind === "image" && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={viewer.src} alt={viewer.item.name} />
              )}
              {viewer.kind === "pdf" && <iframe src={viewer.src} title={viewer.item.name} />}
              {viewer.kind === "video" && <video src={viewer.src} controls playsInline />}
              {viewer.kind === "audio" && <audio src={viewer.src} controls />}
              {viewer.kind === "text" && (
                <pre>
                  {viewer.text}
                  {viewer.truncated ? "\n\n… (shortened - download the file to see all of it)" : ""}
                </pre>
              )}
              {viewer.kind === "none" && (
                <p className="nopreview">No preview for this type of file. Use Download.</p>
              )}
            </div>
          </div>
        )}

        {flights.map((f) => (
          <div
            key={f.id}
            className="flight"
            style={{ left: `${f.item.x * 100}%`, top: `${f.item.y * 100}%`, width: itemSize, height: itemSize, "--dx": `${f.dx}px`, "--dy": `${f.dy}px` }}
            onAnimationEnd={() => setFlights((list) => list.filter((x) => x.id !== f.id))}
          >
            <Preview item={f.item} />
          </div>
        ))}

        <div className="cursor" ref={cursorRef} />
      </div>

      <ul className="help">
        <li>✊ <b>Fist</b> over a file to grab it. It follows your hand.</li>
        <li>🖐 Take it to the <b>{narrow ? "bottom" : "right"} edge of your video</b> (the blue strip appears) and <b>open your hand</b>, or flick it {narrow ? "down" : "to the right"}, to send it. Open your hand anywhere else to just drop it.</li>
        <li>☝️ <b>Point with your index finger</b> at <b>View</b> or <b>Download</b> on a file and hold it there for a moment: the button fills up and presses itself.</li>
        <li>You can also drag a file with the mouse, or click View / Download.</li>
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

function Item({ item, held, size, elRef, onPointerDown, onView, onDownload, onRemove }) {
  return (
    <div
      ref={elRef}
      className={`item ${held ? "held" : ""} ${item.mine ? "" : "arrived"}`}
      style={{ left: `${item.x * 100}%`, top: `${item.y * 100}%`, width: size, height: size }}
      onPointerDown={onPointerDown}
    >
      <Preview item={item} />
      <div className="meta" title={item.name}>
        <span className="name">{item.name}</span>
        <span className="size">{formatSize(item.size)}</span>
      </div>
      <div className="actions">
        <button data-act="view" onClick={onView} type="button">View</button>
        <button data-act="download" onClick={onDownload} type="button">Download</button>
        <button data-act="remove" onClick={onRemove} type="button" aria-label="Remove">✕</button>
      </div>
    </div>
  );
}
