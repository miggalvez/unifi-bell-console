/**
 * Carries talkback audio to the speakers over a WebRTC data channel, instead
 * of the talkback WebSocket.
 *
 * Why it exists: Protect relays the WebSocket's frames on its main thread, and
 * that thread stops for 0.3–1.9s every five minutes (see SPEAKER_AUDIO_PORT in
 * talkback.ts). Audio relayed during a stop is lost. UniFi Core — a separate
 * program on the same console — gives every signed-in client a WebRTC peer,
 * and a data channel on it labelled
 *
 *     tcp:/proxy/protect/api/tcp/talkback?speaker=<speaker id>
 *
 * is bridged by Core's native code: Core asks Protect to open the speaker's
 * session (the same startSinkStream the WebSocket causes), Protect answers
 * with where the audio goes, and from then on every message on the channel
 * leaves the console as one datagram to the speaker without passing through
 * Protect's main thread. The console is still the sender, which is what
 * Protect 7.4's source filter on the speakers insists on.
 *
 * Heard on the school's four speakers on 2026-12-07 (UniFi Core 6.0.132,
 * Protect 7.4.114, speaker firmware 1.0.8) from a separate test client: speech
 * and a tone played through two of Protect's stops with no audible gap, and
 * Protect's logs show all four sessions opened and released cleanly.
 *
 * The contract, read from UniFi Core 6.0.132's own code on 2026-12-08. It is
 * undocumented and can change with any UniFi OS update:
 *
 *   - Signalling is one WebSocket, wss://<console>/api/ws/webrtc/local, opened
 *     with the session cookie. We send one JSON message carrying our offer;
 *     Core answers { event: "answer", answer } and then one
 *     { event: "icecandidate", mid, candidate } per address it can be reached
 *     at. Our own addresses travel inside the offer.
 *   - Core closes a peer that has not connected within 20s.
 *   - A channel labelled "placeholder" is accepted and ignored. One is needed
 *     so that there is something to negotiate before any speaker is involved.
 *   - Messages sent on a talkback channel before its bridge is up are held (up
 *     to 1 MB) and forwarded when it opens.
 *   - When Protect refuses the session, or the bridge ends for any reason,
 *     Core closes the channel. That is the only answer there ever is: like the
 *     WebSocket, the channel is write-only.
 *
 * NEVER add a media track to this peer. A request for one hung UniFi Core on
 * the school's console on 2026-12-07 until its watchdog restarted it two
 * minutes later, and for those two minutes nothing could reach a speaker.
 * Data channels only.
 */
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import type { DataChannel, PeerConnection } from "node-datachannel";
import { env } from "@/env";
import type { PrivateSession } from "./private";

/**
 * How long the peer may take to connect before the delivery gives up on it and
 * uses the relay. On the console's own network it connects in well under a
 * second; anything slower is not worth holding a bell or an alert for.
 */
export const RTC_CONNECT_TIMEOUT_MS = 3_000;

/** How long one speaker's channel may take to open on a connected peer. */
export const RTC_CHANNEL_OPEN_MS = 2_000;

/**
 * After the peer could not be set up, how long deliveries go straight to the
 * relay without trying again. Without this, a console that has stopped
 * offering the peer would cost every alert the full connect timeout.
 */
export const RTC_RETRY_AFTER_MS = 5 * 60_000;

/** The peer could not be set up. Nothing has been asked of any speaker. */
export class RtcUnavailable extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RtcUnavailable";
  }
}

/** One speaker's talkback session, carried on the peer. */
export interface BridgeChannel {
  /** False once the channel or the peer under it has closed. */
  isOpen(): boolean;
  /** Hands one frame to the channel. Throws if it has closed. */
  send(frame: Buffer): void;
  /** True while the native transport still has queued bytes. */
  pending?(): boolean;
  close(): void;
}

type Lib = typeof import("node-datachannel");

let libLoading: Promise<Lib> | null = null;
let stopping: Promise<void> | undefined;

// close() starts native teardown. Keep each wrapper reachable until its
// close notification, including channels that never finished opening.
const nativeHandles = new Map<PeerConnection | DataChannel, Promise<void>>();

function trackNativeHandle(handle: PeerConnection | DataChannel): () => void {
  const closed = Promise.withResolvers<void>();
  nativeHandles.set(handle, closed.promise);
  return () => {
    nativeHandles.delete(handle);
    closed.resolve();
  };
}

/**
 * Loaded only when a delivery asks for it: the library is native code, and a
 * console that leaves this off should never depend on it having installed.
 */
function loadLib(): Promise<Lib> {
  libLoading ??= import("node-datachannel").then((m) => {
    // Depending on how this file was compiled the exports sit on the module
    // itself or on its default export.
    const named = m as Lib;
    if (typeof named.PeerConnection === "function") return named;
    return (m as unknown as { default?: Lib }).default ?? named;
  });
  return libLoading;
}

interface Peer {
  pc: PeerConnection;
  ws: WebSocket;
  alive: boolean;
  channels: Set<DataChannel>;
}

/** Epoch ms before which no new peer is attempted. Shared by the whole process. */
let unavailableUntil = 0;
let unavailableWhy = "";

/** For tests, and for a script that has just been told the console is back. */
export function resetRtcAvailability(): void {
  unavailableUntil = 0;
  unavailableWhy = "";
}

/**
 * One peer for one delivery, with a channel per speaker. Opened lazily by the
 * first speaker that asks; every other speaker shares that one connection
 * attempt and its outcome. If the peer dies mid-delivery, the next speaker to
 * ask (a loop reconnecting) starts a new one.
 */
export class RtcBridge {
  private current: Promise<Peer> | null = null;
  private readonly peers = new Set<Peer>();
  private closed = false;

  constructor(private readonly session: PrivateSession) {}

  /**
   * Opens one speaker's talkback session on the peer. Rejects with
   * RtcUnavailable when the peer itself could not be had, and with a plain
   * Error when this speaker's channel would not open; either way the channel
   * is gone and nothing was sent, so the caller may use the relay instead.
   */
  async open(speakerId: string): Promise<BridgeChannel> {
    const peer = await this.peer();
    if (this.closed || stopping) throw new RtcUnavailable("the delivery has already ended");
    let dc: DataChannel;
    try {
      dc = peer.pc.createDataChannel(`tcp:/proxy/protect/api/tcp/talkback?speaker=${encodeURIComponent(speakerId)}`);
    } catch (err) {
      throw new Error(`could not create the speaker's channel: ${(err as Error).message}`, { cause: err });
    }
    let open = false;
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`the speaker's channel did not open within ${RTC_CHANNEL_OPEN_MS / 1000}s`)),
          RTC_CHANNEL_OPEN_MS,
        );
        trackChannel(peer, dc, () => {
          clearTimeout(timer);
          open = false;
          reject(new Error("the speaker's channel closed before it opened"));
        });
        dc.onOpen(() => {
          clearTimeout(timer);
          open = true;
          resolve();
        });
        dc.onError((message) => {
          clearTimeout(timer);
          open = false;
          reject(new Error(`the speaker's channel failed: ${message}`));
        });
      });
    } catch (err) {
      closeChannel(peer, dc);
      throw err;
    }
    return {
      isOpen: () => open && peer.alive,
      pending: () => dc.bufferedAmount() > 0,
      send(frame) {
        if (!open || !peer.alive) throw new Error("the speaker's channel has closed");
        // The return value only says whether the frame went out at once or was
        // queued; a channel that cannot take it throws.
        dc.sendMessageBinary(frame);
      },
      close() {
        open = false;
        closeChannel(peer, dc);
      },
    };
  }

  /**
   * Resolves once the peer is connected, starting it if nobody has yet. Lets a
   * caller get the connection under way while it is still busy with something
   * else (encoding the audio), and lets a script check the signalling alone:
   * no speaker is involved until open() is called.
   */
  async connected(): Promise<void> {
    await this.peer();
  }

  /** The addresses the connected peer is using, for a script to print. */
  route(): string | null {
    for (const peer of this.peers) {
      if (!peer.alive) continue;
      try {
        const pair = peer.pc.getSelectedCandidatePair();
        if (pair) return `${pair.local.address}:${pair.local.port} to ${pair.remote.address}:${pair.remote.port}`;
      } catch {
        /* not worth failing over */
      }
    }
    return null;
  }

  /** Ends every session opened here and drops the peer. Safe to call twice. */
  close(): void {
    this.closed = true;
    for (const peer of this.peers) dropPeer(peer);
    this.peers.clear();
    this.current = null;
  }

  private async peer(): Promise<Peer> {
    // One replacement per call: a peer that dies the moment it connects is not
    // going to be cured by connecting again and again while a bell waits.
    for (let tries = 0; tries < 2; tries++) {
      if (this.closed) throw new RtcUnavailable("the delivery has already ended");
      const attempt = (this.current ??= this.connect());
      const peer = await attempt;
      if (peer.alive) return peer;
      // It connected and has since died. Whoever notices first clears it; the
      // next turn of the loop starts the one replacement everyone shares.
      if (this.current === attempt) this.current = null;
      this.peers.delete(peer);
      dropPeer(peer);
    }
    throw new RtcUnavailable("the WebRTC connection to the console keeps dropping");
  }

  private async connect(): Promise<Peer> {
    if (Date.now() < unavailableUntil) throw new RtcUnavailable(unavailableWhy);
    let peer: Peer;
    try {
      const lib = await loadLib();
      peer = await signIn(this.session, (cookie, csrf) => connectPeer(lib, cookie, csrf));
    } catch (err) {
      const why = (err as Error).message ?? String(err);
      unavailableUntil = Date.now() + RTC_RETRY_AFTER_MS;
      unavailableWhy = why;
      throw new RtcUnavailable(why, { cause: err });
    }
    // The delivery ended while this was connecting (its audio would not
    // encode, say). That is no fault of the console's: let the peer go and
    // leave the next delivery free to try.
    if (this.closed) {
      dropPeer(peer);
      throw new RtcUnavailable("the delivery has already ended");
    }
    this.peers.add(peer);
    return peer;
  }
}

class HandshakeRefused extends Error {
  constructor(readonly status: number) {
    super(`the console refused the WebRTC signalling connection: HTTP ${status}`);
  }
}

/**
 * Runs one connection attempt with the session's cookie, and once more with a
 * fresh sign-in if the console answered 401 — the same expiry the talkback
 * WebSocket and every HTTP call recover from.
 */
async function signIn<T>(
  session: PrivateSession,
  attempt: (cookie: string, csrf: string | null) => Promise<T>,
): Promise<T> {
  const first = await session.authHeaders();
  try {
    return await attempt(first.cookie, first.csrf);
  } catch (err) {
    if (!(err instanceof HandshakeRefused) || err.status !== 401) throw err;
    session.invalidate(first.cookie);
    const again = await session.authHeaders();
    return attempt(again.cookie, again.csrf);
  }
}

function connectPeer(lib: Lib, cookie: string, csrf: string | null): Promise<Peer> {
  return new Promise<Peer>((resolve, reject) => {
    if (stopping) throw new RtcUnavailable("WebRTC is shutting down");
    // No ICE servers: this only ever runs on the console's own network, and
    // the console is reached at its own address.
    const pc = new lib.PeerConnection("bell-console", { iceServers: [] });
    const ws = new WebSocket(`wss://${env.protectHost}/api/ws/webrtc/local`, {
      headers: {
        Cookie: cookie,
        Origin: `https://${env.protectHost}`,
        ...(csrf ? { "X-CSRF-Token": csrf } : {}),
      },
      // Consoles ship a self-signed certificate; PROTECT_TLS_VERIFY=true is for
      // one that has had a trusted certificate installed.
      rejectUnauthorized: env.protectTlsVerify,
    });
    const peer: Peer = { pc, ws, alive: false, channels: new Set() };

    let settled = false;
    let placeholderOpen = false;
    const resolveIfReady = (): void => {
      if (settled || !peer.alive || !placeholderOpen) return;
      settled = true;
      clearTimeout(timer);
      resolve(peer);
    };
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      dropPeer(peer);
      reject(err);
    };
    const timer = setTimeout(
      () => fail(new Error(peer.alive
        ? "the console did not acknowledge the WebRTC placeholder channel before the connection timeout"
        : `no WebRTC connection to the console within ${RTC_CONNECT_TIMEOUT_MS / 1000}s`)),
      RTC_CONNECT_TIMEOUT_MS,
    );

    // The offer goes out once both halves are ready: the socket open, and our
    // own addresses gathered into the description.
    let socketOpen = false;
    let offer: string | null = null;
    let offerSent = false;
    const sendOffer = (): void => {
      if (!socketOpen || offer === null || offerSent) return;
      offerSent = true;
      ws.send(
        JSON.stringify({
          connectionId: randomUUID(),
          offer,
          iceServers: [],
          client: "web",
          clientVersion: "bell-console",
          os: process.platform,
          clientId: randomUUID(),
        }),
      );
    };

    // Core may name an address before its answer has been read; the library
    // refuses a candidate that arrives before the description it belongs to.
    let answered = false;
    const early: { candidate: string; mid: string }[] = [];
    const addCandidate = (candidate: string, mid: string): void => {
      try {
        pc.addRemoteCandidate(candidate, mid);
      } catch {
        /* one unusable address is not a failure; the others may still work */
      }
    };

    ws.on("open", () => {
      socketOpen = true;
      sendOffer();
    });
    ws.on("unexpected-response", (_req, res) => fail(new HandshakeRefused(res.statusCode ?? 0)));
    // After the peer is up the socket has done its job: it may close, or fail,
    // without that meaning anything for the audio.
    ws.on("error", (err) => { if (!peer.alive) fail(err); });
    ws.on("close", () => {
      if (!peer.alive) fail(new Error("the console closed the WebRTC signalling connection before the peer connected"));
    });
    ws.on("message", (raw) => {
      if (settled || peer.alive) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type === "ERROR") {
        fail(new Error(`the console refused the WebRTC connection: ${String(msg.message ?? "no reason given")}`));
        return;
      }
      // "sdpcomplete" repeats the answer with every address in it; it only
      // matters if the plain answer never came.
      if (msg.event === "answer" || (msg.event === "sdpcomplete" && !answered)) {
        const sdp = sdpOf(msg.answer);
        if (!sdp) return;
        try {
          pc.setRemoteDescription(sdp, "answer");
        } catch (err) {
          fail(new Error(`the console's WebRTC answer was not usable: ${(err as Error).message}`));
          return;
        }
        answered = true;
        for (const c of early.splice(0)) addCandidate(c.candidate, c.mid);
      } else if (msg.event === "icecandidate" && typeof msg.candidate === "string") {
        const candidate = msg.candidate.replace(/^a=/, "");
        const mid = typeof msg.mid === "string" ? msg.mid : "0";
        if (answered) addCandidate(candidate, mid);
        else early.push({ candidate, mid });
      }
    });

    pc.onGatheringStateChange((state) => {
      if (settled || state !== "complete" || offer !== null) return;
      const sdp = pc.localDescription()?.sdp;
      if (!sdp) {
        fail(new Error("could not build a WebRTC offer"));
        return;
      }
      offer = sdp;
      sendOffer();
    });
    const peerClosed = trackNativeHandle(pc);
    pc.onStateChange((state) => {
      if (state === "closed") peerClosed();
      if (state === "connected") {
        if (settled) return;
        peer.alive = true;
        resolveIfReady();
      } else if (state === "failed" || state === "closed" || state === "disconnected") {
        // Before it connected this ends the attempt; afterwards it is how a
        // delivery in progress learns that its channels are gone.
        const wasUp = settled && peer.alive;
        peer.alive = false;
        fail(new Error(`the WebRTC connection to the console ${state === "closed" ? "closed" : state}`));
        // Let go of the sessions it held, or the speakers stay claimed by a
        // connection nobody is sending on. Not from inside its own callback.
        if (wasUp) setImmediate(() => dropPeer(peer));
      }
    });

    try {
      // libdatachannel 0.24.6 reports "connected" before it opens the initial
      // channels. Adding speakers during that pass can send OPEN twice on the
      // same stream, which makes the receiver close it. The placeholder's ACK
      // means the initial pass has already selected its channels.
      const placeholder = pc.createDataChannel("placeholder");
      trackChannel(peer, placeholder, () => fail(new Error("the WebRTC placeholder channel closed during setup")));
      placeholder.onError((message) => fail(new Error(`the WebRTC placeholder channel failed: ${message}`)));
      placeholder.onOpen(() => {
        placeholderOpen = true;
        resolveIfReady();
      });
    } catch (err) {
      fail(err as Error);
    }
  });
}

function sdpOf(answer: unknown): string | null {
  if (typeof answer === "string") return answer;
  const sdp = (answer as { sdp?: unknown } | null)?.sdp;
  return typeof sdp === "string" ? sdp : null;
}

function closeQuietly(target: { close(): void }): void {
  try {
    target.close();
  } catch {
    /* already closed */
  }
}

function trackChannel(peer: Peer, dc: DataChannel, onClosed?: () => void): void {
  const closed = trackNativeHandle(dc);
  peer.channels.add(dc);
  dc.onClosed(() => {
    peer.channels.delete(dc);
    closed();
    onClosed?.();
  });
}

function closeChannel(peer: Peer, dc: DataChannel): void {
  if (peer.channels.delete(dc)) closeQuietly(dc);
}

function dropPeer(peer: Peer): void {
  peer.alive = false;
  for (const dc of peer.channels) closeChannel(peer, dc);
  // A socket that is still connecting throws from close() into an "error"
  // event; make sure something is listening.
  peer.ws.on("error", () => {});
  closeQuietly(peer.ws);
  closeQuietly(peer.pc);
}

/**
 * After a script closes its bridges, wait for native close callbacks before
 * stopping the process-wide library. The worker reuses it between deliveries.
 */
export function shutdownRtc(): Promise<void> {
  if (!libLoading) return Promise.resolve();
  return stopping ??= stopLib(libLoading);
}

async function stopLib(loading: Promise<Lib>): Promise<void> {
  const lib = await loading.catch(() => null);
  if (!lib) return;
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(
    new Error(`WebRTC shutdown timed out waiting for ${nativeHandles.size} native close notifications`),
  ), 5_000);
  try {
    await Promise.race([Promise.all(nativeHandles.values()), timeout.promise]);
    lib.cleanup();
  } finally {
    clearTimeout(timer);
  }
}
