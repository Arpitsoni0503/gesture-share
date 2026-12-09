// Peer-to-peer video between the two browsers (WebRTC).
// The relay only carries the small "signal" messages used to set the call up;
// the video itself flows directly between the browsers.
//
// Uses the "perfect negotiation" pattern so both sides can add or remove their
// camera at any time without the two offers clashing.

const DEFAULT_ICE = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }];

export class PeerLink {
  /**
   * @param {object} o
   * @param {string} o.id               this browser's random id (decides who is "polite")
   * @param {(msg: object) => void} o.send   sends a signal message through the relay
   * @param {(stream: MediaStream) => void} o.onRemoteStream
   * @param {(active: boolean) => void} o.onRemoteActive  friend's video is flowing / stopped
   * @param {(stream: MediaStream) => void} [o.onRemoteAudio]  friend's microphone arrived
   * @param {(state: string) => void} [o.onLinkState]  "connecting" | "connected" | "failed"
   * @param {RTCIceServer[]} [o.iceServers]  STUN/TURN servers from the relay
   */
  constructor({ id, send, onRemoteStream, onRemoteActive, onRemoteAudio, onLinkState, iceServers }) {
    this.id = id;
    this.send = send;
    this.onRemoteStream = onRemoteStream;
    this.onRemoteActive = onRemoteActive;
    this.onRemoteAudio = onRemoteAudio;
    this.onLinkState = onLinkState;
    this.makingOffer = false;
    this.ignoreOffer = false;
    this.pc = new RTCPeerConnection({ iceServers: iceServers?.length ? iceServers : DEFAULT_ICE });

    this.pc.onnegotiationneeded = async () => {
      try {
        this.makingOffer = true;
        await this.pc.setLocalDescription();
        this.send({ type: "signal", from: this.id, description: this.pc.localDescription });
      } catch (err) {
        console.error("offer failed", err);
      } finally {
        this.makingOffer = false;
      }
    };

    this.pc.onicecandidate = ({ candidate }) => {
      if (candidate) this.send({ type: "signal", from: this.id, candidate });
    };

    this.pc.oniceconnectionstatechange = () => {
      const st = this.pc.iceConnectionState;
      if (st === "connected" || st === "completed") this.onLinkState?.("connected");
      else if (st === "failed") {
        this.onLinkState?.("failed");
        this.pc.restartIce(); // try again with fresh candidates
      } else if (st === "disconnected") this.onLinkState?.("connecting");
    };

    // "Is the friend's camera live?" is decided by whether decoded video frames
    // are actually arriving, not by track mute events: Chrome does not reliably
    // fire those when both sides add a camera at the same moment.
    this.active = false;
    this.busy = false;
    this.stalled = 0;
    this.shownTrackId = null;
    this.decoded = new Map();
    this.pc.ontrack = ({ track }) => {
      if (track.kind === "audio") this.onRemoteAudio?.(new MediaStream([track]));
      else this.refresh();
    };
    this.timer = setInterval(() => this.refresh(), 700);
  }

  async refresh() {
    if (this.busy || this.pc.signalingState === "closed") return;
    this.busy = true;
    try {
      const stats = await this.pc.getStats();
      let liveTrackId = null;
      stats.forEach((r) => {
        if (r.type !== "inbound-rtp" || r.kind !== "video") return;
        const before = this.decoded.get(r.id) ?? 0;
        const now = r.framesDecoded ?? 0;
        this.decoded.set(r.id, now);
        if (now > before) liveTrackId = r.trackIdentifier ?? "unknown";
      });

      if (liveTrackId !== null) {
        this.stalled = 0;
        const receiver =
          this.pc.getReceivers().find((x) => x.track && x.track.id === liveTrackId) ??
          this.pc.getReceivers().find((x) => x.track && x.track.kind === "video");
        if (receiver && receiver.track.id !== this.shownTrackId) {
          this.shownTrackId = receiver.track.id;
          this.onRemoteStream(new MediaStream([receiver.track]));
        }
        if (!this.active) {
          this.active = true;
          this.onRemoteActive(true);
        }
      } else if (this.active && ++this.stalled >= 3) {
        this.active = false; // no new frames for ~2s: camera stopped
        this.onRemoteActive(false);
      }
    } catch {
      // connection closing; nothing to report
    } finally {
      this.busy = false;
    }
  }

  /** Start (or stop, with null) sending this browser's camera. */
  setLocalStream(stream) {
    if (this.pc.signalingState === "closed") return;
    for (const sender of this.pc.getSenders()) {
      if (sender.track) this.pc.removeTrack(sender);
    }
    if (stream) for (const track of stream.getTracks()) this.pc.addTrack(track, stream);
  }

  /** Signals are handled strictly one after another, in arrival order. */
  handleSignal(msg) {
    this.queue = (this.queue ?? Promise.resolve()).then(() => this.process(msg));
    return this.queue;
  }

  async process({ from, description, candidate }) {
    const pc = this.pc;
    if (pc.signalingState === "closed") return;
    const polite = this.id > from;
    try {
      if (description) {
        const collision =
          description.type === "offer" && (this.makingOffer || pc.signalingState !== "stable");
        this.ignoreOffer = !polite && collision;
        if (this.ignoreOffer) return;
        await pc.setRemoteDescription(description);
        if (description.type === "offer") {
          await pc.setLocalDescription();
          this.send({ type: "signal", from: this.id, description: pc.localDescription });
        }
      } else if (candidate) {
        try {
          await pc.addIceCandidate(candidate);
        } catch (err) {
          if (!this.ignoreOffer) throw err;
        }
      }
    } catch (err) {
      console.error("signal failed", err);
    }
  }

  close() {
    clearInterval(this.timer);
    this.pc.onnegotiationneeded = null;
    this.pc.onicecandidate = null;
    this.pc.oniceconnectionstatechange = null;
    this.pc.ontrack = null;
    this.pc.close();
  }
}
