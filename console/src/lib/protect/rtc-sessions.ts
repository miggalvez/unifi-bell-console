import { SpeakerInUse } from "./errors";
import type { PrivateSession } from "./private";
import { RtcBridge, type BridgeChannel } from "./rtc-bridge";

import { FRAME_MS, LEAD_MS } from "./talkback-relay";
export const BRIDGE_ARM_MS = 1_000;
export const BRIDGE_TAIL_MS = 950;

// One silent AAC-LC ADTS frame (ffmpeg, mono, 24 kHz). Keep an already
// sounding channel paced while the next file encodes. Never prime with it.
export const SILENT_FRAME = Buffer.from("fff15840017ffc01182007", "hex");
const HANDOFF_LIMIT_MS = 4000;

interface Slot {
  id: string;
  channel: BridgeChannel;
  releasePeer: () => void;
  active: () => boolean;
  releaseSpeaker: (accepted: boolean) => Promise<void> | void;
  owner: symbol | null;
  ready: number;
  next?: number; // nominal playout time of the next frame, including the lead
  timer?: ReturnType<typeof setTimeout>;
}

// Only the scheduler worker can transfer live channels. Each handle has a
// unique owner token. An old sender waking from a timer cannot send or close
// a channel after its replacement has taken ownership.
const live = new Map<string, Slot>();
let generation = 0;
let latestRequest = 0;

function dispose(slot: Slot) {
  if (live.get(slot.id) !== slot) return;
  live.delete(slot.id);
  clearTimeout(slot.timer);
  slot.owner = null;
  const accepted = slot.next !== undefined || slot.channel.isOpen();
  try { slot.channel.close(); } finally { slot.releasePeer(); }
  return Promise.resolve(slot.releaseSpeaker(accepted)).catch(err => console.warn("Could not release WebRTC speaker", slot.id, err));
}

function park(slot: Slot, pending: () => boolean) {
  clearTimeout(slot.timer);
  slot.owner = null;
  const expires = Date.now() + HANDOFF_LIMIT_MS;
  const pump = () => {
    if (live.get(slot.id) !== slot || slot.owner !== null) return;
    const now = Date.now();
    try {
      if (now >= expires || !pending() || !slot.active() || !slot.channel.isOpen()) return dispose(slot);
    } catch { return dispose(slot); }
    if (slot.next !== undefined && slot.next - LEAD_MS <= now) {
      try { slot.channel.send(SILENT_FRAME); } catch { return dispose(slot); }
      slot.next = Math.max(slot.next, now + LEAD_MS - FRAME_MS) + FRAME_MS;
    }
    const due = slot.next === undefined ? now + 50 : Math.min(expires, slot.next - LEAD_MS);
    slot.timer = setTimeout(pump, Math.max(1, Math.ceil(due - now)));
  };
  return pump();
}

export class RtcDelivery {
  private readonly token = Symbol();
  private epoch = generation;
  private readonly request: number;
  private switching = false;
  private sent = false;
  private stopBy = Infinity;
  private bridge?: RtcBridge;
  private users = 0;
  private finished = false;

  constructor(private readonly session: PrivateSession, private readonly overrideTargets?: string[]) {
    this.request = overrideTargets ? ++latestRequest : latestRequest;
  }

  // Encode before taking the channel. On the normal path the last old frame
  // is followed by the first new frame on the very same clock.
  activate(): boolean {
    if (!this.overrideTargets || this.superseded) return false;
    let transferred = false;
    this.switching = true;
    this.epoch = ++generation;
    for (const slot of live.values()) {
      if (this.overrideTargets.includes(slot.id) && slot.channel.isOpen()) {
        clearTimeout(slot.timer);
        slot.owner = this.token;
        transferred = true;
      } else dispose(slot);
    }
    return transferred;
  }

  get superseded() {
    return this.epoch !== generation || (!!this.overrideTargets && !this.switching && this.request !== latestRequest);
  }

  // Give an incoming recording a short chance to encode while the existing
  // source still feeds the channel. A plain Stop never waits. If encoding
  // takes longer, retire the old sound and keep pacing silence briefly.
  stopRequested(stop: boolean, pending?: () => boolean) {
    if (this.superseded) return true;
    if (!stop) return false;
    if (!this.sent || !pending?.()) return true;
    this.stopBy = Math.min(this.stopBy, Date.now() + 250);
    return Date.now() >= this.stopBy;
  }

  private releaseIfIdle() {
    if (this.finished && this.users === 0) {
      this.bridge?.close();
      this.bridge = undefined;
    }
  }

  async close() {
    this.finished = true;
    // Also release unused reservations if encoding failed or Stop won.
    const stops = [];
    for (const slot of live.values()) if (slot.owner === this.token) stops.push(dispose(slot));
    this.releaseIfIdle();
    await Promise.all(stops);
  }

  async open(id: string) {
    if (this.superseded || this.finished) throw new Error("delivery interrupted");
    let slot = live.get(id);
    if (slot && !slot.channel.isOpen()) { dispose(slot); slot = undefined; }
    if (slot && slot.owner !== this.token) throw new SpeakerInUse("speaker already in use");
    const reused = !!slot;
    if (!slot) {
      this.bridge ??= new RtcBridge(this.session);
      const { claimRtcStream } = await import("./speaker-stream");
      await this.bridge.connected();
      const assertCurrent = () => {
        if (this.superseded || this.finished || live.has(id)) throw new SpeakerInUse("delivery interrupted");
      };
      const claim = await claimRtcStream(id, this.session, assertCurrent);
      let channel: BridgeChannel;
      try {
        assertCurrent();
        channel = await this.bridge.open(id);
      } catch (err) {
        if (!claim.abandon()) throw new SpeakerInUse("a newer delivery claimed the speaker");
        throw err;
      }
      const owned = claim.opened();
      if (!owned || this.superseded || this.finished || live.has(id)) {
        channel.close();
        if (owned) await claim.release();
        throw new SpeakerInUse("delivery interrupted");
      }
      this.users++;
      slot = {
        id, channel, active: claim.active, owner: this.token, ready: Date.now() + BRIDGE_ARM_MS,
        releasePeer: () => { this.users--; this.releaseIfIdle(); },
        releaseSpeaker: accepted => {
          if (accepted) return claim.release();
          claim.abandon();
        },
      };
      live.set(id, slot);
    }
    const current = slot;
    clearTimeout(current.timer);
    const owns = () => current.owner === this.token && live.get(id) === current;
    const stillActive = () => {
      if (!owns()) return false;
      if (!current.active()) throw new SpeakerInUse("speaker taken over by another delivery");
      return true;
    };
    return {
      bridged: true,
      // Continue the old clock, including the audio already queued. A second
      // opening burst would double the lead at every interruption.
      resume: reused ? {
        ready: current.ready,
        // During final drain the previous clock can be entirely in the past.
        // Refill at most one normal lead in that case.
        next: current.next === undefined ? undefined : Math.max(Date.now(), current.next),
      } : undefined,
      isOpen: () => stillActive() && current.channel.isOpen(),
      drained: () => owns() && current.channel.isOpen() && !current.channel.pending?.(),
      send: (frame: Buffer, nominal: number) => {
        if (!stillActive()) throw new SpeakerInUse("delivery interrupted");
        current.channel.send(frame);
        this.sent = true;
        current.next = nominal + FRAME_MS;
      },
      keepAlive() {},
      close: (handoff?: () => boolean) => {
        if (!owns()) return;
        if (handoff && current.channel.isOpen()) return park(current, handoff);
        else return dispose(current);
      },
    };
  }
}
