// Pure helpers for turning MediaPipe hand landmarks into a gesture.

const FINGERS = [
  [8, 6], // index tip, index PIP
  [12, 10],
  [16, 14],
  [20, 18],
];

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/** "fist" | "open" | "other" for one hand's 21 landmarks. */
export function classify(landmarks) {
  const wrist = landmarks[0];
  let extended = 0;
  for (const [tip, pip] of FINGERS) {
    if (dist(landmarks[tip], wrist) > dist(landmarks[pip], wrist)) extended++;
  }
  if (extended <= 1) return "fist";
  if (extended >= 3) return "open";
  return "other";
}

/** Palm centre in stage coordinates (0..1), mirrored to match the selfie view. */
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
