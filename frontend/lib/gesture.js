// Pure helpers for turning MediaPipe hand landmarks into a gesture.

const FINGERS = [
  [8, 6], // index tip, index PIP
  [12, 10], // middle
  [16, 14], // ring
  [20, 18], // pinky
];

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/** "point" | "fist" | "open" | "other" for one hand's 21 landmarks. */
export function classify(landmarks) {
  const wrist = landmarks[0];
  const extended = FINGERS.map(([tip, pip]) => dist(landmarks[tip], wrist) > dist(landmarks[pip], wrist));
  const [index, middle, ring, pinky] = extended;
  const count = extended.filter(Boolean).length;

  if (index && !middle && !ring && !pinky) return "point"; // only the index finger out
  if (count <= 1) return "fist";
  if (count >= 3) return "open";
  return "other";
}

/** Palm centre in camera-frame coordinates (0..1), mirrored to match the selfie view. */
export function palmCenter(landmarks) {
  let x = 0;
  let y = 0;
  const ids = [0, 5, 9, 13, 17];
  for (const i of ids) {
    x += landmarks[i].x;
    y += landmarks[i].y;
  }
  return { x: 1 - x / ids.length, y: y / ids.length };
}

/** Index fingertip in camera-frame coordinates (0..1), mirrored. */
export function fingertip(landmarks) {
  return { x: 1 - landmarks[8].x, y: landmarks[8].y };
}

/**
 * Where a point in the camera frame (0..1) lands inside the pane that shows the
 * video with object-fit: cover. A camera that is not the same shape as the pane
 * (phones, 16:9 laptop cameras) is cropped, so this keeps the dot on the hand.
 */
export function videoToPane(p, videoW, videoH, paneW, paneH) {
  const scale = Math.max(paneW / videoW, paneH / videoH);
  const clamp = (n) => Math.min(1, Math.max(0, n));
  return {
    x: clamp((p.x * videoW * scale + (paneW - videoW * scale) / 2) / paneW),
    y: clamp((p.y * videoH * scale + (paneH - videoH * scale) / 2) / paneH),
  };
}
