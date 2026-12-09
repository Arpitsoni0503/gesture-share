// Puts the hand-tracking files under public/ so the page never needs a CDN.
// Runs automatically after `npm install`.
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";

const wasmSrc = "node_modules/@mediapipe/tasks-vision/wasm";
if (existsSync(wasmSrc)) {
  mkdirSync("public/mediapipe", { recursive: true });
  cpSync(wasmSrc, "public/mediapipe", { recursive: true });
  console.log("mediapipe wasm copied to public/mediapipe");
}

const model = "public/models/hand_landmarker.task";
if (!existsSync(model)) {
  const url =
    "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";
  console.log("downloading hand model...");
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    mkdirSync("public/models", { recursive: true });
    writeFileSync(model, Buffer.from(await res.arrayBuffer()));
    console.log("hand model saved to", model);
  } catch (err) {
    console.error("Could not download the hand model:", err.message);
    console.error("Download it manually from:\n ", url, "\nand save it as", model);
    process.exit(1);
  }
}
