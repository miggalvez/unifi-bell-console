import { beforeEach, describe, expect, it, vi } from "vitest";

// RtcBridge sets up a WebRTC peer with the console through UniFi Core's
// signalling WebSocket and opens one data channel per speaker. These tests
// replace the two outside seams — the WebSocket and the WebRTC library — with
// fakes that follow the contract read from UniFi Core 6.0.132, so what is
// under test is the conversation: what we send, in what order we act on what
// comes back, and what happens when the console does not play along.

type Signalling = "ok" | "401-then-ok" | "silent" | "error-message" | "closes";

const seams = vi.hoisted(() => ({
  signalling: "ok" as Signalling,
  /** Every signalling socket opened: its URL, headers, and what was sent on it. */
  sockets: [] as {
    url: string; headers: Record<string, string>; sent: Record<string, unknown>[]; closed: boolean; endSignalling(): void;
  }[],
  /** Every peer made, with what was done to it, in order. */
  peers: [] as {
    log: string[];
    labels: string[];
    closed: boolean;
    connected: boolean;
    setState(state: string): void;
    channels: { label: string; closed: boolean; sent: number; fireOpen(): void; fireClosed(): void }[];
  }[],
  /** Labels whose channel never opens / closes instead of opening. */
  channelNeverOpens: new Set<string>(),
  channelClosesInstead: new Set<string>(),
  cleanups: 0,
  deferCloseEvents: false,
}));

vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeSocket extends EventEmitter {
    private readonly record: (typeof seams.sockets)[number];
    constructor(url: string, opts: { headers: Record<string, string> }) {
      super();
      this.record = { url, headers: opts.headers, sent: [], closed: false, endSignalling: () => this.emit("close") };
      const nth = seams.sockets.push(this.record);
      setTimeout(() => {
        if (seams.signalling === "401-then-ok" && nth === 1) {
          this.emit("unexpected-response", {}, { statusCode: 401 });
          return;
        }
        if (seams.signalling === "closes") {
          this.emit("close");
          return;
        }
        this.emit("open");
      }, 0);
    }
    send(text: string): void {
      this.record.sent.push(JSON.parse(text) as Record<string, unknown>);
      if (seams.signalling === "silent") return;
      if (seams.signalling === "error-message") {
        setTimeout(() => this.emit("message", JSON.stringify({ type: "ERROR", message: "Not authorized" })), 0);
        return;
      }
      // Like the real console: an address can arrive before the answer does.
      setTimeout(() => {
        this.emit("message", JSON.stringify({ event: "icecandidate", seq: 1, mid: "0", mline_index: 0, candidate: "a=candidate:1 1 UDP 1 10.0.0.1 5000 typ host" }));
        this.emit("message", JSON.stringify({ event: "answer", seq: 2, answer: "v=0 answer" }));
        this.emit("message", JSON.stringify({ event: "sdpcomplete", seq: 3, answer: "v=0 answer complete" }));
      }, 0);
    }
    close(): void {
      this.record.closed = true;
    }
  }
  return { default: FakeSocket };
});

vi.mock("node-datachannel", () => {
  class FakePeer {
    private readonly record: (typeof seams.peers)[number];
    private onState: (s: string) => void = () => {};
    private onGathering: (s: string) => void = () => {};
    private answered = false;
    constructor(_name: string, config: { iceServers: unknown[] }) {
      this.record = {
        log: [`new iceServers=${config.iceServers.length}`],
        labels: [],
        closed: false,
        connected: false,
        channels: [],
        setState: (s) => this.onState(s),
      };
      seams.peers.push(this.record);
    }
    onStateChange(cb: (s: string) => void): void {
      this.onState = cb;
    }
    onGatheringStateChange(cb: (s: string) => void): void {
      this.onGathering = cb;
    }
    localDescription() {
      return { type: "offer", sdp: "v=0 offer with our addresses" };
    }
    setRemoteDescription(sdp: string, type: string): void {
      this.record.log.push(`remote ${type}: ${sdp}`);
      this.answered = true;
    }
    addRemoteCandidate(candidate: string, mid: string): void {
      // The real library refuses a candidate that comes before the description.
      if (!this.answered) throw new Error("no remote description yet");
      this.record.log.push(`candidate mid=${mid}: ${candidate}`);
      setTimeout(() => {
        this.record.connected = true;
        this.onState("connected");
        if (!seams.channelNeverOpens.has("placeholder")) this.record.channels[0].fireOpen();
      }, 0);
    }
    createDataChannel(label: string) {
      this.record.labels.push(label);
      if (label === "placeholder") setTimeout(() => this.onGathering("complete"), 0);
      let onOpen = () => {};
      let onClosed = () => {};
      const channel = { label, closed: false, sent: 0, fireOpen: () => onOpen(), fireClosed: () => onClosed() };
      this.record.channels.push(channel);
      if (label !== "placeholder") {
        setTimeout(() => {
          if (seams.channelNeverOpens.has(label)) return;
          if (seams.channelClosesInstead.has(label)) onClosed();
          else onOpen();
        }, 0);
      }
      return {
        onOpen: (cb: () => void) => (onOpen = cb),
        onClosed: (cb: () => void) => (onClosed = cb),
        onError: () => {},
        sendMessageBinary: () => {
          channel.sent++;
          return true;
        },
        close: () => {
          channel.closed = true;
          if (!seams.deferCloseEvents) queueMicrotask(onClosed);
        },
      };
    }
    getSelectedCandidatePair() {
      return { local: { address: "10.0.0.9", port: 4000 }, remote: { address: "10.0.0.1", port: 5000 } };
    }
    close(): void {
      this.record.closed = true;
      if (!seams.deferCloseEvents) queueMicrotask(() => this.onState("closed"));
    }
  }
  return { PeerConnection: FakePeer, cleanup: () => seams.cleanups++ };
});

const { RtcBridge, RtcUnavailable, resetRtcAvailability, shutdownRtc, RTC_CONNECT_TIMEOUT_MS, RTC_CHANNEL_OPEN_MS } =
  await import("@/lib/protect/rtc-bridge");

/** A Protect session whose cookie changes each time it is thrown away. */
function fakeSession() {
  let generation = 1;
  const invalidated: (string | undefined)[] = [];
  return {
    invalidated,
    session: {
      authHeaders: async () => ({ cookie: `TOKEN=${generation}`, csrf: `csrf-${generation}` }),
      invalidate: (refused?: string) => {
        invalidated.push(refused);
        generation++;
      },
    } as unknown as ConstructorParameters<typeof RtcBridge>[0],
  };
}

const label = (id: string) => `tcp:/proxy/protect/api/tcp/talkback?speaker=${id}`;

beforeEach(() => {
  seams.deferCloseEvents = false;
  seams.signalling = "ok";
  seams.sockets.length = 0;
  seams.peers.length = 0;
  seams.channelNeverOpens.clear();
  seams.channelClosesInstead.clear();
  resetRtcAvailability();
});

describe("setting up the peer", () => {
  it("waits for the placeholder acknowledgment before opening any speaker channels", async () => {
    seams.channelNeverOpens.add("placeholder");
    const bridge = new RtcBridge(fakeSession().session);
    const opening = Promise.all(["a", "b", "c", "d"].map((id) => bridge.open(id)));
    await vi.waitFor(() => expect(seams.peers[0]?.connected).toBe(true));
    const peer = seams.peers[0];
    expect(peer.labels).toEqual(["placeholder"]);
    // The transport is connected, so signalling can finish before the ACK.
    seams.sockets[0].endSignalling();
    peer.channels[0].fireOpen();
    expect((await opening).every((channel) => channel.isOpen())).toBe(true);
    bridge.close();
  });

  it("reports the peer unavailable if the placeholder closes before acknowledgment", async () => {
    seams.channelNeverOpens.add("placeholder");
    const bridge = new RtcBridge(fakeSession().session);
    const result = bridge.open("a").catch((err: unknown) => err);
    await vi.waitFor(() => expect(seams.peers[0]?.connected).toBe(true));
    seams.peers[0].channels[0].fireClosed();
    expect(await result).toBeInstanceOf(RtcUnavailable);
    expect(seams.peers[0].labels).toEqual(["placeholder"]);
    expect(seams.peers[0].closed).toBe(true);
    bridge.close();
  });

  it("keeps the connection deadline when the placeholder is never acknowledged", async () => {
    seams.channelNeverOpens.add("placeholder");
    vi.useFakeTimers();
    try {
      const bridge = new RtcBridge(fakeSession().session);
      const result = bridge.connected().catch((err: unknown) => err);
      await vi.waitFor(() => expect(seams.peers[0]?.connected).toBe(true));
      await vi.advanceTimersByTimeAsync(RTC_CONNECT_TIMEOUT_MS);
      expect(await result).toMatchObject({ name: "RtcUnavailable", message: expect.stringMatching(/acknowledge/) });
      expect(seams.peers[0].labels).toEqual(["placeholder"]);
      expect(seams.peers[0].closed).toBe(true);
      bridge.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends one offer on the console's signalling socket, signed in as the console is", async () => {
    const { session } = fakeSession();
    const bridge = new RtcBridge(session);
    await bridge.connected();

    expect(seams.sockets).toHaveLength(1);
    const socket = seams.sockets[0];
    expect(socket.url).toBe("wss://protect.test.invalid/api/ws/webrtc/local");
    expect(socket.headers.Cookie).toBe("TOKEN=1");
    expect(socket.headers.Origin).toBe("https://protect.test.invalid");
    expect(socket.headers["X-CSRF-Token"]).toBe("csrf-1");
    expect(socket.sent).toHaveLength(1);
    expect(socket.sent[0]).toMatchObject({
      offer: "v=0 offer with our addresses",
      iceServers: [],
      client: "web",
    });
    expect(typeof socket.sent[0].connectionId).toBe("string");
    expect(typeof socket.sent[0].clientId).toBe("string");
    bridge.close();
  });

  it("negotiates with a placeholder channel only: no speaker is involved, and no media track", async () => {
    const { session } = fakeSession();
    const bridge = new RtcBridge(session);
    await bridge.connected();
    expect(seams.peers[0].labels).toEqual(["placeholder"]);
    expect(seams.peers[0].log[0]).toBe("new iceServers=0");
    bridge.close();
  });

  it("holds an address that arrives before the answer, and takes the answer once", async () => {
    const { session } = fakeSession();
    const bridge = new RtcBridge(session);
    await bridge.connected();
    // The answer first, then the address (its "a=" prefix removed); the
    // complete answer that follows is a repeat and is left alone.
    expect(seams.peers[0].log.slice(1)).toEqual([
      "remote answer: v=0 answer",
      "candidate mid=0: candidate:1 1 UDP 1 10.0.0.1 5000 typ host",
    ]);
    expect(bridge.route()).toBe("10.0.0.9:4000 to 10.0.0.1:5000");
    bridge.close();
  });

  it("an expired sign-in is renewed once and the connection made with the fresh one", async () => {
    seams.signalling = "401-then-ok";
    const { session, invalidated } = fakeSession();
    const bridge = new RtcBridge(session);
    await bridge.connected();
    expect(invalidated).toEqual(["TOKEN=1"]);
    expect(seams.sockets.map((s) => s.headers.Cookie)).toEqual(["TOKEN=1", "TOKEN=2"]);
    // The refused attempt's peer was let go.
    expect(seams.peers[0].closed).toBe(true);
    expect(seams.peers[1].closed).toBe(false);
    bridge.close();
  });

  it("every speaker shares the one connection attempt", async () => {
    const { session } = fakeSession();
    const bridge = new RtcBridge(session);
    const [a, b] = await Promise.all([bridge.open("hall"), bridge.open("gym")]);
    expect(seams.sockets).toHaveLength(1);
    expect(seams.peers).toHaveLength(1);
    expect(seams.peers[0].labels).toEqual(["placeholder", label("hall"), label("gym")]);
    expect(a.isOpen() && b.isOpen()).toBe(true);
    bridge.close();
  });
});

describe("when the peer cannot be had", () => {
  it(
    "a console that never answers is given up on, and not asked again for a while",
    async () => {
      seams.signalling = "silent";
      const { session } = fakeSession();
      const t0 = Date.now();
      const first = new RtcBridge(session);
      const err = await first.open("hall").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RtcUnavailable);
      expect((err as Error).message).toMatch(/no WebRTC connection to the console/);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(RTC_CONNECT_TIMEOUT_MS - 20);
      expect(seams.peers[0].closed).toBe(true);
      expect(seams.sockets[0].closed).toBe(true);
      // No speaker's channel was ever created.
      expect(seams.peers[0].labels).toEqual(["placeholder"]);
      first.close();

      // The next delivery does not pay the timeout again: it is told at once.
      seams.signalling = "ok";
      const t1 = Date.now();
      const second = new RtcBridge(session);
      const again = await second.open("hall").catch((e: unknown) => e);
      expect(again).toBeInstanceOf(RtcUnavailable);
      expect(Date.now() - t1).toBeLessThan(200);
      expect(seams.sockets).toHaveLength(1);
      second.close();

      resetRtcAvailability();
      const third = new RtcBridge(session);
      await third.connected();
      third.close();
    },
    10_000,
  );

  it("a refusal from the console is passed on in its own words", async () => {
    seams.signalling = "error-message";
    const { session } = fakeSession();
    const bridge = new RtcBridge(session);
    const err = await bridge.connected().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RtcUnavailable);
    expect((err as Error).message).toMatch(/Not authorized/);
    bridge.close();
  });

  it("the signalling socket closing before the peer is up ends the attempt", async () => {
    seams.signalling = "closes";
    const { session } = fakeSession();
    const bridge = new RtcBridge(session);
    const err = await bridge.connected().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RtcUnavailable);
    expect((err as Error).message).toMatch(/closed the WebRTC signalling connection/);
    bridge.close();
  });
});

describe("a speaker's channel", () => {
  it("carries each frame as one message, and closing it ends the session", async () => {
    const { session } = fakeSession();
    const bridge = new RtcBridge(session);
    const channel = await bridge.open("hall");
    channel.send(Buffer.from([1, 2, 3]));
    channel.send(Buffer.from([4, 5, 6]));
    const fake = seams.peers[0].channels.find((c) => c.label === label("hall"))!;
    expect(fake.sent).toBe(2);
    channel.close();
    expect(fake.closed).toBe(true);
    expect(channel.isOpen()).toBe(false);
    expect(() => channel.send(Buffer.from([7]))).toThrow(/closed/);
    bridge.close();
  });

  it("closed by the console (Protect refused, or the bridge ended): no longer open, and says so on send", async () => {
    const { session } = fakeSession();
    const bridge = new RtcBridge(session);
    const channel = await bridge.open("hall");
    seams.peers[0].channels.find((c) => c.label === label("hall"))!.fireClosed();
    expect(channel.isOpen()).toBe(false);
    expect(() => channel.send(Buffer.from([1]))).toThrow(/closed/);
    bridge.close();
  });

  it("one that closes instead of opening is an ordinary failure, not a lost peer", async () => {
    seams.channelClosesInstead.add(label("gym"));
    const { session } = fakeSession();
    const bridge = new RtcBridge(session);
    const err = await bridge.open("gym").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(RtcUnavailable);
    expect((err as Error).message).toMatch(/closed before it opened/);
    // The peer is still good for the others.
    expect((await bridge.open("hall")).isOpen()).toBe(true);
    expect(seams.peers).toHaveLength(1);
    bridge.close();
  });

  it(
    "one that never opens is closed again after a short wait, so the relay can safely be used",
    async () => {
      seams.channelNeverOpens.add(label("gym"));
      const { session } = fakeSession();
      const bridge = new RtcBridge(session);
      const t0 = Date.now();
      const err = await bridge.open("gym").catch((e: unknown) => e);
      expect((err as Error).message).toMatch(/did not open/);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(RTC_CHANNEL_OPEN_MS - 20);
      expect(seams.peers[0].channels.find((c) => c.label === label("gym"))!.closed).toBe(true);
      bridge.close();
    },
    6_000,
  );
});

describe("when the peer dies mid-delivery", () => {
  it("its channels stop being open, their sessions are let go, and the next speaker to ask gets a new peer", async () => {
    const { session } = fakeSession();
    const bridge = new RtcBridge(session);
    const hall = await bridge.open("hall");
    seams.peers[0].setState("disconnected");
    expect(hall.isOpen()).toBe(false);
    expect(() => hall.send(Buffer.from([1]))).toThrow(/closed/);

    const again = await bridge.open("hall");
    expect(again.isOpen()).toBe(true);
    expect(seams.peers).toHaveLength(2);
    expect(seams.peers[0].closed).toBe(true);
    expect(seams.peers[0].channels.find((c) => c.label === label("hall"))!.closed).toBe(true);
    bridge.close();
  });
});

describe("ending the delivery", () => {
  it("closes every channel, the signalling socket and the peer, and may be called twice", async () => {
    const { session } = fakeSession();
    const bridge = new RtcBridge(session);
    await Promise.all([bridge.open("hall"), bridge.open("gym")]);
    bridge.close();
    bridge.close();
    const peer = seams.peers[0];
    expect(peer.channels.every((c) => c.closed)).toBe(true);
    expect(peer.closed).toBe(true);
    expect(seams.sockets[0].closed).toBe(true);
    // And it cannot be used afterwards.
    await expect(bridge.open("hall")).rejects.toBeInstanceOf(RtcUnavailable);
    expect(seams.peers).toHaveLength(1);
  });

  it("a delivery that ends while the peer is still connecting lets it go, and does not count against the console", async () => {
    const { session } = fakeSession();
    const bridge = new RtcBridge(session);
    const connecting = bridge.connected().catch((e: unknown) => e);
    bridge.close();
    expect(await connecting).toBeInstanceOf(RtcUnavailable);
    expect(seams.peers[0].closed).toBe(true);
    expect(seams.sockets[0].closed).toBe(true);
    // The very next delivery is free to use the data channel.
    const next = new RtcBridge(session);
    await next.connected();
    expect(seams.peers).toHaveLength(2);
    next.close();
  });

  it("waits for native close notifications from every channel and peer before cleaning up", async () => {
    const bridge = new RtcBridge(fakeSession().session);
    const speaker = await bridge.open("hall");
    seams.deferCloseEvents = true;
    speaker.close();
    bridge.close();
    const before = seams.cleanups;
    const stopping = shutdownRtc();
    const peer = seams.peers[0];
    peer.setState("closed");
    peer.channels.find((c) => c.label === label("hall"))!.fireClosed();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(seams.cleanups).toBe(before);
    peer.channels.find((c) => c.label === "placeholder")!.fireClosed();
    await stopping;
    expect(seams.cleanups).toBe(before + 1);
  });
});
