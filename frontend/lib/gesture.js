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
