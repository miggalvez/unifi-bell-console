import { describe, expect, it, vi } from "vitest";

// With `rtc` on, a delivery sends its audio over a channel on the console's
// WebRTC peer and uses Protect's relay only when that cannot be had. These
// tests replace the outside seams — ffmpeg, the Protect login, the talkback
// WebSocket, and the peer itself — so what is under test is which way each
// speaker's audio goes, and what the result says about it.

type ChannelMode = "ok" | "will-not-open" | "refused-by-protect" | "cut-off" | "closes-while-waiting";

const seams = vi.hoisted(() => ({
  /** Whether the peer can be set up at all. */
  peer: "ok" as "ok" | "unavailable",
  /** How each speaker's channel behaves, keyed by speaker id. Default "ok". */
  channels: new Map<string, ChannelMode>(),
  /** Channel behaviour for a speaker's SECOND and later channels (a loop reconnecting). */
  channelsAfterFirst: new Map<string, ChannelMode>(),
  bridgesMade: 0,
  bridgesClosed: 0,
  /** Every channel opened, in order, by speaker id. */
  channelsOpened: [] as string[],
  channelsClosed: [] as string[],
  /** Frames sent over a channel, per speaker. */
  channelSends: new Map<string, number>(),
  channelFirstSendAt: new Map<string, number>(),
  channelOpenedAt: new Map<string, number>(),
  /** Frames sent through the talkback WebSocket, per speaker. */
  wsSends: new Map<string, number>(),
  udp: [] as string[],
  frames: 5,
  adts(n: number): Buffer {
    const len = 9;
    const one = Buffer.alloc(len);
    one[0] = 0xff;
    one[1] = 0xf1;
    one[3] = (len >> 11) & 0x03;
    one[4] = (len >> 3) & 0xff;
    one[5] = (len & 0x07) << 5;
    return Buffer.concat(Array.from({ length: n }, () => one));
  },
}));

vi.mock("node:child_process", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    spawn: () => {
      const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      setTimeout(() => {
        proc.stdout.emit("data", seams.adts(seams.frames));
        proc.emit("close", 0);
      }, 0);
      return proc;
    },
  };
});

vi.mock("@/lib/protect/private", () => ({
  PrivateSession: class {},
  getPrivateSession: () => ({ authHeaders: async () => ({ cookie: "TOKEN=x" }), invalidate: () => {}, stopSpeakerStream: async () => {} }),
}));

vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeSocket extends EventEmitter {
    static OPEN = 1;
    readyState = 0;
    private readonly speaker: string;
    constructor(url: string) {
      super();
      this.speaker = new URL(url).searchParams.get("speaker")!;
      setTimeout(() => {
        this.readyState = 1;
        this.emit("open");
      }, 0);
    }
    ping(): void {}
    send(): void {
      seams.wsSends.set(this.speaker, (seams.wsSends.get(this.speaker) ?? 0) + 1);
    }
    close(): void {
      this.readyState = 3;
    }
  }
  return { default: FakeSocket };
});

vi.mock("node:dgram", () => ({
  default: {
    createSocket: () => ({
      on() {},
      send(_frame: Buffer, _port: number, host: string, cb?: (err: Error | null) => void) {
        seams.udp.push(host);
        setImmediate(() => cb?.(null));
      },
      close() {},
    }),
  },
}));

vi.mock("@/lib/protect/rtc-bridge", () => ({
  RtcBridge: class {
    constructor() {
      seams.bridgesMade++;
    }
    async connected(): Promise<void> {
      if (seams.peer === "unavailable") throw new Error("no WebRTC connection to the console within 3s");
    }
    async open(speakerId: string) {
      if (seams.peer === "unavailable") throw new Error("no WebRTC connection to the console within 3s");
      const first = !seams.channelsOpened.includes(speakerId);
      const mode = (first ? undefined : seams.channelsAfterFirst.get(speakerId)) ?? seams.channels.get(speakerId) ?? "ok";
      if (mode === "will-not-open") throw new Error("the speaker's channel did not open within 2s");
      seams.channelsOpened.push(speakerId);
      seams.channelOpenedAt.set(speakerId, Date.now());
      let open = true;
      let sent = 0;
      // Protect refuses the session: UniFi Core closes the channel moments later.
      if (mode === "refused-by-protect") setTimeout(() => (open = false), 50);
      return {
        isOpen: () => open,
        send() {
          // The channel closed during the wait before this frame, after the
          // sender had looked and found it open: the send itself is the news.
          if (mode === "closes-while-waiting" && sent >= 2) {
            open = false;
            throw new Error("the speaker's channel has closed");
          }
          if (!open) throw new Error("the speaker's channel has closed");
          if (!seams.channelFirstSendAt.has(speakerId)) seams.channelFirstSendAt.set(speakerId, Date.now());
          seams.channelSends.set(speakerId, (seams.channelSends.get(speakerId) ?? 0) + 1);
          sent++;
          if (mode === "cut-off" && sent >= 2) open = false;
        },
        close() {
          open = false;
          seams.channelsClosed.push(speakerId);
        },
      };
    }
    close(): void {
      seams.bridgesClosed++;
    }
  },
}));

await import("@/lib/protect/speaker-stream");
const { streamToSpeakers, streamLoopToSpeakers, TalkbackError, BRIDGE_ARM_MS } = await import(
  "@/lib/protect/talkback"
);

function reset(channels: Record<string, ChannelMode> = {}, peer: "ok" | "unavailable" = "ok"): void {
  seams.peer = peer;
  seams.channels.clear();
  seams.channelsAfterFirst.clear();
  for (const [id, mode] of Object.entries(channels)) seams.channels.set(id, mode);
  seams.bridgesMade = 0;
  seams.bridgesClosed = 0;
  seams.channelsOpened.length = 0;
  seams.channelsClosed.length = 0;
  seams.channelSends.clear();
  seams.channelFirstSendAt.clear();
  seams.channelOpenedAt.clear();
  seams.wsSends.clear();
  seams.udp.length = 0;
}

const wsTotal = () => [...seams.wsSends.values()].reduce((a, b) => a + b, 0);
const channelTotal = () => [...seams.channelSends.values()].reduce((a, b) => a + b, 0);

describe("streamToSpeakers over the console's data channel", () => {
  it("off unless asked for: no peer is ever made", async () => {
    reset();
    const r = await streamToSpeakers(["hall", "gym"], { beeps: 1 });
    expect(seams.bridgesMade).toBe(0);
    expect(wsTotal()).toBe(10);
    expect(r.bridged).toBe(0);
    expect(r.bridgeError).toBeUndefined();
  });

  it("every frame goes over a channel, none through Protect's relay", async () => {
    reset();
    const r = await streamToSpeakers(["hall", "gym"], { beeps: 1, rtc: true });
    expect(r.sent).toEqual([5, 5]);
    expect(seams.channelSends.get("hall")).toBe(5);
    expect(seams.channelSends.get("gym")).toBe(5);
    expect(wsTotal()).toBe(0);
    expect(r.bridged).toBe(2);
    expect(r.bridgeError).toBeUndefined();
    expect(r.missed).toEqual([]);
    // Each session is ended by closing its channel, and the one peer is dropped.
    expect(seams.channelsClosed.sort()).toEqual(["gym", "hall"]);
    expect(seams.bridgesMade).toBe(1);
    expect(seams.bridgesClosed).toBe(1);
  });

  it("waits one second before the first frame on a fresh WebRTC channel", async () => {
    reset();
    vi.useFakeTimers();
    try {
      const delivery = streamToSpeakers(["hall"], { beeps: 1, rtc: true });
      await vi.runAllTimersAsync();
      await delivery;
      expect(seams.channelFirstSendAt.get("hall")! - seams.channelOpenedAt.get("hall")!).toBe(1_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("no peer to be had: everything is relayed through Protect, and the result says why", async () => {
    reset({}, "unavailable");
    const r = await streamToSpeakers(["hall", "gym"], { beeps: 1, rtc: true });
    expect(r.sent).toEqual([5, 5]);
    expect(wsTotal()).toBe(10);
    expect(channelTotal()).toBe(0);
    expect(r.bridged).toBe(0);
    expect(r.bridgeError).toMatch(/no WebRTC connection/);
    expect(r.missed).toEqual([]);
  });

  it("one speaker's channel will not open: that one is relayed, the other is not", async () => {
    reset({ gym: "will-not-open" });
    const r = await streamToSpeakers(["hall", "gym"], { beeps: 1, rtc: true });
    expect(r.sent).toEqual([5, 5]);
    expect(seams.channelSends.get("hall")).toBe(5);
    expect(seams.wsSends.get("hall")).toBeUndefined();
    expect(seams.wsSends.get("gym")).toBe(5);
    expect(seams.channelSends.get("gym")).toBeUndefined();
    expect(r.bridged).toBe(1);
    expect(r.bridgeError).toMatch(/did not open/);
  });

  it("retries a refused room once, then relays only that room", async () => {
    vi.useFakeTimers();
    try {
      reset({ gym: "refused-by-protect" });
      const job = streamToSpeakers(["hall", "gym"], { beeps: 1, rtc: true });
      await vi.advanceTimersByTimeAsync(25_000);
      const result = await job;
      expect(result.sent).toEqual([5, 5]);
      expect(result.missed).toEqual([]);
      expect(result.bridged).toBe(1);
      expect(result.bridgeError).toMatch(/refused/);
      expect(seams.channelsOpened).toEqual(["hall", "gym", "gym"]);
      expect([...seams.wsSends]).toEqual([["gym", 5]]);
    } finally { vi.useRealTimers(); }
  });

  it("a channel cut off mid-stream is a shortfall, marked partial, and is not replayed over the relay", async () => {
    reset({ gym: "cut-off" });
    const r = await streamToSpeakers(["hall", "gym"], { beeps: 1, rtc: true });
    expect(r.sent).toEqual([5, 2]);
    expect(r.missed).toEqual([{ speakerId: "gym", partial: true, error: undefined }]);
    expect(wsTotal()).toBe(0);
    expect(r.bridged).toBe(2);
  });

  it("a channel that closes while a frame waits its turn retains the reason and partial count", async () => {
    reset({ gym: "closes-while-waiting" });
    const r = await streamToSpeakers(["hall", "gym"], { beeps: 1, rtc: true });
    expect(r.sent).toEqual([5, 2]);
    expect(r.missed).toEqual([{ speakerId: "gym", partial: true, error: "the speaker's channel has closed" }]);
    expect(wsTotal()).toBe(0);
  });

  it("a speaker being sent its audio directly keeps its WebSocket and gets no channel", async () => {
    reset();
    const r = await streamToSpeakers(["hall", "gym"], {
      beeps: 1,
      rtc: true,
      directHosts: new Map([["hall", "10.0.0.1"]]),
    });
    expect(seams.channelsOpened).toEqual(["gym"]);
    expect(seams.udp.filter((h) => h === "10.0.0.1")).toHaveLength(5);
    expect(seams.channelSends.get("gym")).toBe(5);
    expect(wsTotal()).toBe(0);
    expect(r.direct).toBe(1);
    expect(r.bridged).toBe(1);
  });

  it("does not open a peer when the audio could not be encoded", async () => {
    reset();
    seams.frames = 0;
    const err = await streamToSpeakers(["hall"], { beeps: 1, rtc: true })
      .catch((e: unknown) => e)
      .finally(() => (seams.frames = 5));
    expect(err).toBeInstanceOf(TalkbackError);
    expect(seams.channelsOpened).toEqual([]);
    expect(seams.bridgesMade).toBe(0);
  });
});

describe("streamLoopToSpeakers over the console's data channel", () => {
  const loop = (ids: string[], o: { until: number; rtc?: boolean; shouldStop?: () => boolean }) =>
    streamLoopToSpeakers(ids, { files: ["a.mp3"], shouldStop: () => false, ...o });

  it("every cycle goes over the channels, none through Protect's relay", async () => {
    reset();
    const r = await loop(["hall", "gym"], { until: Date.now() + BRIDGE_ARM_MS + 400, rtc: true });
    expect(seams.channelSends.get("hall")).toBeGreaterThan(5);
    expect(seams.channelSends.get("hall")).toBe(seams.channelSends.get("gym"));
    expect(wsTotal()).toBe(0);
    expect(r.cycles).toBeGreaterThan(0);
    expect(r.bridged).toBe(2);
    expect(r.bridgeError).toBeUndefined();
    expect(seams.bridgesClosed).toBe(1);
  });

  it("no peer to be had: the alert still sounds, relayed, and the result says why", async () => {
    reset({}, "unavailable");
    const r = await loop(["hall"], { until: Date.now() + BRIDGE_ARM_MS + 400, rtc: true });
    expect(seams.wsSends.get("hall")).toBeGreaterThan(5);
    expect(channelTotal()).toBe(0);
    expect(r.cycles).toBeGreaterThan(0);
    expect(r.bridged).toBe(0);
    expect(r.bridgeError).toMatch(/no WebRTC connection/);
  });

  it(
    "a channel that dies mid-stream is reopened on the peer, and the loop carries on over it",
    async () => {
      reset({ hall: "cut-off" });
      seams.channelsAfterFirst.set("hall", "ok");
      const r = await loop(["hall"], {
        until: Date.now() + 60_000,
        rtc: true,
        // Stop once the second channel has carried a couple of whole cycles.
        shouldStop: () => seams.channelsOpened.length >= 2 && (seams.channelSends.get("hall") ?? 0) >= 2 + 10,
      });
      expect(seams.channelsOpened).toEqual(["hall", "hall"]);
      expect(r.reconnects).toBe(1);
      expect(wsTotal()).toBe(0);
      expect(r.bridged).toBe(1);
      expect(r.cycles).toBeGreaterThan(0);
      expect(r.ended).toBe("stopped");
    },
    20_000,
  );

  it(
    "a channel that closes while a frame waits its turn is reopened too, instead of ending that room's alert",
    async () => {
      reset({ hall: "closes-while-waiting" });
      seams.channelsAfterFirst.set("hall", "ok");
      const r = await loop(["hall", "gym"], {
        until: Date.now() + 60_000,
        rtc: true,
        shouldStop: () => seams.channelsOpened.filter((id) => id === "hall").length >= 2 && (seams.channelSends.get("hall") ?? 0) >= 2 + 10,
      });
      expect(seams.channelsOpened.filter((id) => id === "hall")).toHaveLength(2);
      expect(r.reconnects).toBe(1);
      expect(r.missed).toEqual([]);
      expect(wsTotal()).toBe(0);
      expect(r.ended).toBe("stopped");
    },
    20_000,
  );
});
