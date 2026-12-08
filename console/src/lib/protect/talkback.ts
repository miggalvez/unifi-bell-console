import dgram from "node:dgram";
import { isIPv4 } from "node:net";
import WebSocket from "ws";
import { SpeakerInUse } from "./errors";
import { PrivateSession, getPrivateSession } from "./private";
import { RtcDelivery, BRIDGE_ARM_MS, BRIDGE_TAIL_MS, SILENT_FRAME } from "./rtc-sessions";
import {
  ARM_MS, TAIL_MS, SYNC_WAIT_MS, FRAME_MS, LEAD_MS, LATE_NOTE_MS,
  DIRECT_KEEPALIVE_FRAMES, SESSION_RECOVERY_MS, TalkbackError,
  directSink, encodeAdts, everySpeakerFailed, openTalkbackSocket, sleep,
  streamToSpeakers as streamRelay, streamLoopToSpeakers as loopRelay,
  type DirectSink, type SpeakerShortfall,
  type StreamOptions as RelayStreamOptions, type LoopOptions as RelayLoopOptions,
  type FanOutResult as RelayFanOutResult, type LoopResult as RelayLoopResult,
} from "./talkback-relay";

export { ARM_MS, TAIL_MS, SYNC_WAIT_MS, FRAME_MS, LEAD_MS, LATE_NOTE_MS,
  SESSION_RECOVERY_MS, TalkbackError, encodeAdts, splitAdts, streamToSpeaker,
  SPEAKER_AUDIO_PORT, type SpeakerShortfall } from "./talkback-relay";
export { BRIDGE_ARM_MS };

interface InterruptOptions {
  /** A recorded emergency takes over existing channels for its targets. */
  override?: boolean;
  /** A replacement is pending in the worker. Keep the link paced briefly. */
  handoffPending?: (speakerId?: string) => boolean;
}

export interface StreamOptions extends RelayStreamOptions, InterruptOptions {
  rtc?: boolean;
}

export interface FanOutResult extends RelayFanOutResult {
  interrupted?: boolean;
  bridged: number;
  bridgeError?: string;
}

export async function streamToSpeakers(speakerIds: string[], opts: StreamOptions): Promise<FanOutResult> {
  if (!opts.rtc) return { ...await streamRelay(speakerIds, opts), bridged: 0 };
  const session = getPrivateSession();
  const route = openRoute(session, opts, speakerIds);
  const stopped = () => {
    const stop = !!opts.shouldStop?.();
    return route.bridge.stopRequested(stop, opts.handoffPending);
  };
  let frames: Buffer[];
  try {
    // Encode once, fan out — all sockets get identical frames.
    frames = await encodeAdts(opts);
  } catch (err) {
    await route.bridge.close();
    throw new TalkbackError((err as Error).message, false, { cause: err });
  }
  if (frames.length === 0) {
    await route.bridge.close();
    throw new TalkbackError("no audio frames produced by ffmpeg", false);
  }

  const transferred = !stopped() && route.bridge.activate();
  const gate = startGate(speakerIds.length, transferred);
  const sharedStart = gate.start;
  const startedAt: (number | undefined)[] = speakerIds.map(() => undefined);
  const hosts = speakerIds.map((id) => {
    const host = opts.directHosts?.get(id);
    return host !== undefined && isIPv4(host) ? host : undefined;
  });
  // One socket serves every direct speaker. Its errors must never take the
  // process down; a failed send is reported through the sink instead.
  const udp = hosts.some((h) => h !== undefined) ? dgram.createSocket("udp4") : null;
  udp?.on("error", () => {});
  const viaBridge: boolean[] = speakerIds.map(() => false);
  const results = await Promise.allSettled(
    speakerIds.map(async (id, i) => {
      const host = hosts[i];
      let reported = false;
      try {
        for (let attempt = 0; ; attempt++) {
          if (stopped()) return 0;
          const link = await openLink(session, id, route, host !== undefined, attempt >= 2);
          viaBridge[i] = link.bridged;
          const openedAt = Date.now();
          const armMs = opts.armMs ?? (link.bridged ? BRIDGE_ARM_MS : ARM_MS);
          const ready = link.resume?.ready ?? openedAt + armMs;
          if (!reported) gate.report(ready, link.resume?.next);
          reported = true;
          const shared = await sharedStart;
          const start = Math.max(shared.at, ready);
          startedAt[i] = start;
          try {
            const continued = shared.continuePacing && link.resume?.next !== undefined;
            const direct = udp && host ? directSink(udp, host) : undefined;
            return await sendOnLink(link, frames, start, continued, stopped, direct, () => !!opts.handoffPending?.(id));
          } catch (err) {
            // A channel opening is not acceptance. Retry only this room and
            // only when no frame was sent. Never replay a partially heard bell.
            if (!link.bridged || !(err instanceof TalkbackError) || err.transmitted || !err.retryable) throw err;
            if (attempt >= 1) route.bridgeError ??= "speaker refused two data channels before playback";
            await waitUnless(SESSION_RECOVERY_MS, stopped);
          }
        }
      } finally {
        if (!reported) gate.report();
      }
    }),
  );
  try {
    udp?.close();
  } catch {
    /* already closed */
  }
  // Every channel has been closed by its own sender; this drops the peer.
  await route.bridge.close();
  const sent = results.map((r) => r.status === "fulfilled" ? r.value : r.reason instanceof TalkbackError ? r.reason.sentFrames : 0);
  const interrupted = stopped();
  // Retain partial counts for mixed outcomes. If every sender failed,
  // preserve the aggregate uncertainty and never retry a partial send.
  if (!results.some(r => r.status === "fulfilled" && r.value > 0)) {
    if (interrupted && sent.every(n => n === 0)) throw new TalkbackError("interrupted before playback", false);
    throw everySpeakerFailed(results);
  }
  const missed: SpeakerShortfall[] = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled" && r.value >= frames.length) return;
    const err = r.status === "rejected" ? (r.reason as Error) : undefined;
    missed.push({
      speakerId: speakerIds[i],
      partial: err instanceof TalkbackError ? err.transmitted : sent[i] > 0,
      error: err?.message,
    });
  });
  const { at: shared } = await sharedStart;
  const late = speakerIds.flatMap((speakerId, i) => {
    const lateMs = (startedAt[i] ?? shared) - shared;
    return sent[i] > 0 && lateMs >= LATE_NOTE_MS ? [{ speakerId, lateMs }] : [];
  });
  const direct = hosts.filter((h, i) => h !== undefined && sent[i] > 0).length;
  const bridged = viaBridge.filter((b, i) => b && sent[i] > 0).length;
  return { frames: frames.length, sent, missed, late, direct, bridged, bridgeError: route.bridgeError, ...(interrupted && { interrupted }) };
}

/**
 * One speaker's open talkback session, whichever way it was opened: Protect's
 * talkback WebSocket, or a channel on the console's WebRTC peer. Both are
 * write-only and answer for nothing; closing either ends the session.
 */
interface Link {
  /** True when the audio travels over the console's data channel, not Protect's relay. */
  readonly bridged: boolean;
  isOpen(): boolean;
  /** Hands over one frame. Throws if the session has gone. */
  send(frame: Buffer, nominal: number): void;
  readonly resume?: { ready: number; next?: number };
  /** Keeps a session that is carrying nothing from looking dead. */
  keepAlive(): void;
  drained?(): boolean;
  close(handoff?: () => boolean): void | Promise<void>;
}

function socketLink(ws: WebSocket): Link {
  return {
    bridged: false,
    isOpen: () => ws.readyState === WebSocket.OPEN,
    send: (frame) => ws.send(frame),
    keepAlive: () => {
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    },
    close: () => ws.close(),
  };
}

interface Route {
  bridge: RtcDelivery;
  bridgeError?: string;
}

function openRoute(session: PrivateSession, opts: StreamOptions | LoopOptions, ids: string[]): Route {
  const targets = opts.override ? ids.filter(id => !opts.directHosts?.has(id)) : undefined;
  return { bridge: new RtcDelivery(session, targets) };
}

async function openLink(session: PrivateSession, speakerId: string, route: Route, direct: boolean, relay = false): Promise<Link> {
  if (!direct && !relay) {
    try {
      return await route.bridge.open(speakerId);
    } catch (err) {
      if (route.bridge.superseded || err instanceof SpeakerInUse) throw err;
      route.bridgeError ??= (err as Error).message;
    }
  }
  return socketLink(await openTalkbackSocket(session, speakerId, 5_000));
}

async function waitUnless(ms: number, stop: () => boolean) {
  const end = Date.now() + ms;
  while (Date.now() < end && !stop()) await sleep(Math.min(50, end - Date.now()));
}

interface PlaybackStart {
  at: number;
  continuePacing: boolean;
}

// Give new rooms a short chance to join an emergency on the same clock.
const TAKEOVER_SYNC_WAIT_MS = 1_000;

function startGate(speakers: number, transferred: boolean) {
  const { promise: start, resolve } = Promise.withResolvers<PlaybackStart>();
  const deadline = transferred ? Date.now() + TAKEOVER_SYNC_WAIT_MS : Infinity;
  let readyAt = 0;
  let continuePacing = true;
  let remaining = speakers;
  let cap: ReturnType<typeof setTimeout> | undefined;
  const go = () => {
    clearTimeout(cap);
    // A room can open just before the deadline and still need its arm delay.
    // Each sender honors its own ready time and starts its file at frame zero.
    resolve({ at: Math.max(Date.now(), Math.min(readyAt, deadline)), continuePacing });
  };
  if (transferred) cap = setTimeout(go, TAKEOVER_SYNC_WAIT_MS);
  if (!remaining) go();
  return {
    start,
    report(ready?: number, next?: number) {
      if (ready !== undefined) {
        readyAt = Math.max(readyAt, ready, next ?? 0);
        continuePacing &&= next !== undefined;
        if (!transferred) cap ??= setTimeout(go, SYNC_WAIT_MS);
      }
      if (--remaining === 0) go();
    },
  };
}

/**
 * Sends the frames on an open session, the first one at `startAt` — which must
 * leave the NVR its arm delay after the session opened — and closes it.
 * Taking the start time from the caller is what lets several speakers share
 * one clock. Returns the number of frames transmitted.
 *
 * With a `direct` sink the frames go to it instead and the session carries
 * none: it stays open only because an open session is what keeps the speaker
 * listening, and it still ends the delivery if it closes.
 */
async function sendOnLink(
  link: Link,
  frames: Buffer[],
  startAt: number,
  continuePacing: boolean,
  shouldStop?: () => boolean,
  direct?: DirectSink,
  handoffPending?: () => boolean,
): Promise<number> {
  let sent = 0;
  const stopped = (): boolean => shouldStop?.() ?? false;

  try {
    // Let the NVR arm the device's sink stream; nothing goes out before this.
    // With a stop check the wait is sliced, so a long hold can be abandoned.
    while (!stopped()) {
      if (continuePacing || !link.isOpen()) break;
      const arm = startAt - Date.now();
      if (arm <= 0) break;
      await sleep(shouldStop ? Math.min(arm, 100) : arm);
    }
    for (let i = 0; i < frames.length; i++) {
      if (stopped() || !link.isOpen()) break;
      const wait = startAt + i * FRAME_MS - LEAD_MS - Date.now();
      if (wait > 0) await sleep(wait);
      if (stopped() || !link.isOpen()) break;
      if (direct) {
        direct.send(frames[i]);
        if (i > 0 && i % DIRECT_KEEPALIVE_FRAMES === 0) link.keepAlive();
      } else {
        link.send(frames[i], startAt + i * FRAME_MS);
      }
      sent++;
    }
    // Abandoned on request: a short count, not a refusal by the speaker.
    if (stopped()) return sent;
    const handingOff = handoffPending?.();
    if (sent > 0 && !handingOff) await waitUnless(link.bridged ? BRIDGE_TAIL_MS : TAIL_MS, stopped);
    if (sent === frames.length && !stopped() && !handingOff && link.drained && !link.drained()) {
      throw new Error("channel closed or still had queued audio at the end");
    }
    // Every direct frame must be accounted for before this counts as sent.
    if (direct) await direct.settled();
    // The session closing during the arm delay is the speaker refusing a second
    // session while it is still tearing the last one down. Nothing was sent,
    // so say that plainly instead of returning a silent zero — the caller can
    // then retry safely, knowing no audio reached anyone.
    if (sent === 0) {
      throw new TalkbackError(
        "the speaker closed the talkback session before any audio was sent — still busy with the previous one?",
        false,
        { retryable: true },
      );
    }
    return sent;
  } catch (err) {
    // Already classified (the refusal above): rewrapping it would drop
    // `retryable`, and the caller's safe retry would never run.
    if (err instanceof TalkbackError) throw err;
    throw new TalkbackError((err as Error).message, sent > 0, { cause: err, retryable: !(err instanceof SpeakerInUse) && link.bridged && sent === 0, sentFrames: sent });
  } finally {
    try {
      await link.close(handoffPending);
    } catch {
      /* already closing */
    }
  }
}

export interface LoopOptions extends RelayLoopOptions, InterruptOptions {
  rtc?: boolean;
  /** A resumed drill must start with its spoken label. */
  rejoinAtCycleStart?: boolean;
  onTrouble?: (speakerId: string, problem: string | null) => void;
}

export interface LoopResult extends RelayLoopResult {
  bridged: number;
  bridgeError?: string;
}

export async function streamLoopToSpeakers(speakerIds: string[], opts: LoopOptions): Promise<LoopResult> {
  if (!opts.rtc) return { ...await loopRelay(speakerIds, opts), bridged: 0 };
  const session = getPrivateSession();
  const route = openRoute(session, opts, speakerIds);
  let cycleFrames: Buffer[];
  let gapFrames: Buffer[] = [];
  try {
    cycleFrames = await encodeAdts({ files: opts.files, ffmpegPath: opts.ffmpegPath });
    if (opts.gapSeconds && opts.gapSeconds > 0) {
      gapFrames = await encodeAdts({ silenceSeconds: opts.gapSeconds, ffmpegPath: opts.ffmpegPath });
    }
  } catch (err) {
    await route.bridge.close();
    throw new TalkbackError((err as Error).message, false, { cause: err });
  }
  if (cycleFrames.length === 0) {
    await route.bridge.close();
    throw new TalkbackError("no audio frames produced by ffmpeg", false);
  }

  const transferred = !opts.shouldStop() && Date.now() < opts.until && route.bridge.activate();
  const gate = startGate(speakerIds.length, transferred);
  const hosts = speakerIds.map((id) => {
    const host = opts.directHosts?.get(id);
    return host !== undefined && isIPv4(host) ? host : undefined;
  });
  const udp = hosts.some((h) => h !== undefined) ? dgram.createSocket("udp4") : null;
  udp?.on("error", () => {});
  const results = await Promise.allSettled(
    speakerIds.map((id, i) => {
      const host = hosts[i];
      return loopOneSpeaker(
        session,
        id,
        cycleFrames,
        gapFrames,
        opts,
        gate,
        route,
        udp && host ? { udp, host } : undefined,
      );
    }),
  );
  try {
    udp?.close();
  } catch {
    /* already closed */
  }
  await route.bridge.close();
  const ok = results.filter((r): r is PromiseFulfilledResult<LoopResult> => r.status === "fulfilled");
  if (ok.length === 0) throw everySpeakerFailed(results);
  const missed: SpeakerShortfall[] = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled") return;
    const err = r.reason as Error;
    missed.push({
      speakerId: speakerIds[i],
      partial: err instanceof TalkbackError ? err.transmitted : true,
      error: err?.message,
    });
  });
  const best = ok.map((r) => r.value).sort((a, b) => b.frames - a.frames)[0];
  return {
    ...best,
    reconnects: ok.reduce((a, r) => a + r.value.reconnects, 0),
    missed,
    direct: ok.reduce((a, r) => a + r.value.direct, 0),
    bridged: ok.reduce((a, r) => a + r.value.bridged, 0),
    bridgeError: route.bridgeError,
  };
}

async function loopOneSpeaker(
  session: PrivateSession,
  speakerId: string,
  cycleFrames: Buffer[],
  gapFrames: Buffer[],
  opts: LoopOptions,
  gate: ReturnType<typeof startGate>,
  route: Route,
  directTo?: { udp: dgram.Socket; host: string },
): Promise<LoopResult> {
  // Direct until the OS refuses a send; from then on this speaker is relayed.
  // An alert that has lost its direct route must keep sounding, not stop.
  let sink: DirectSink | null = directTo ? directSink(directTo.udp, directTo.host) : null;
  let cycles = 0;
  let frames = 0;
  let reconnects = 0;
  let ended: LoopResult["ended"] = "until";
  // Which way the latest connection carried the audio.
  let bridged = false;
  // Only the first connection attempt counts towards the shared start; later
  // ones are reconnects, long after everyone else began.
  let firstAttempt = true;
  const reportFirst = (ready?: number, next?: number): void => {
    if (!firstAttempt) return;
    firstAttempt = false;
    gate.report(ready, next);
  };

  const stopped = () => {
    const stop = opts.shouldStop();
    if (route.bridge.stopRequested(stop, opts.handoffPending)) ended = "stopped";
    return ended === "stopped";
  };
  const done = () => stopped() || Date.now() >= opts.until;
  let bridgeFailures = 0;
  let trouble: string | null = null;
  const failed = async (reason: string) => {
    reportFirst();
    trouble = reason;
    opts.onTrouble?.(speakerId, reason);
    // A repeating RTC delivery must keep trying the missing room while the
    // others play. Bound retries by the alert deadline and make Stop prompt.
    reconnects++;
    await waitUnless(SESSION_RECOVERY_MS, done);
  };

  const period = cycleFrames.length + gapFrames.length;
  const cycleMs = period * FRAME_MS;
  const nextCycle = (epoch: number, time: number) => epoch + Math.ceil((time - epoch) / cycleMs) * cycleMs;
  while (!done()) {
    if (opts.rejoinAtCycleStart && frames > 0) {
      // Open near a drill tag. Holding a fresh speaker idle for an entire
      // drill cycle can lose the session before it hears its first frame.
      const { at } = await gate.start;
      const setupMs = BRIDGE_ARM_MS + SYNC_WAIT_MS;
      const openAt = nextCycle(at, Date.now() + setupMs) - setupMs;
      await waitUnless(openAt - Date.now(), done);
      if (done()) break;
    }
    let link: Link;
    try {
      link = await openLink(session, speakerId, route, directTo !== undefined, bridgeFailures >= 2);
    } catch (err) {
      if (stopped()) break;
      if (err instanceof SpeakerInUse) {
        reportFirst();
        throw new TalkbackError(err.message, frames > 0);
      }
      await failed("could not open talkback: " + (err as Error).message);
      continue;
    }

    const openedAt = Date.now();
    bridged = link.bridged;
    const armMs = bridged ? BRIDGE_ARM_MS : ARM_MS;
    const ready = link.resume?.ready ?? openedAt + armMs;
    reportFirst(ready, link.resume?.next);
    let failure: string | null = null;
    try {
      let shared: PlaybackStart | undefined;
      const sharedKnown = gate.start.then((at) => { shared = at; });
      while (shared === undefined && !done()) await Promise.race([sharedKnown, sleep(50)]);
      const epoch = shared?.at ?? ready;
      let t0 = Math.max(epoch, ready);
      // A room that already heard part of this alert rejoins the current
      // phrase or silence. Include the encoded gap in the shared clock.
      let offset = 0;
      let lateOpening = t0 > epoch;
      if (frames > 0 && opts.rejoinAtCycleStart) {
        const boundary = nextCycle(epoch, t0);
        if (boundary - t0 <= SYNC_WAIT_MS) {
          t0 = boundary;
          lateOpening = false;
        }
        // If setup missed the tag and the next one is far away, play one
        // complete labeled announcement now and align the next repetition.
      } else if (frames > 0) {
        const nextFrame = Math.ceil((t0 - epoch) / FRAME_MS);
        offset = nextFrame % period;
        t0 = epoch + nextFrame * FRAME_MS;
        lateOpening = false;
      }
      if (!shared?.continuePacing || link.resume?.next === undefined) {
        await waitUnless(t0 - Date.now(), () => done() || !link.isOpen());
      }
      let i = 0;
      const sendPaced = async (frame: Buffer): Promise<boolean> => {
        if (!link.isOpen()) throw new Error("speaker channel closed");
        const nominal = t0 + i * FRAME_MS;
        const wait = nominal - LEAD_MS - Date.now();
        if (wait > 0) await sleep(wait);
        // Both the owner and the channel can change while this timer sleeps.
        if (stopped()) return false;
        if (!link.isOpen()) throw new Error("speaker channel closed");
        if (sink) {
          try {
            sink.send(frame);
            if (i > 0 && i % DIRECT_KEEPALIVE_FRAMES === 0) link.keepAlive();
          } catch {
            sink = null;
            link.send(frame, nominal);
          }
        } else {
          link.send(frame, nominal);
        }
        i++;
        frames++;
        return true;
      };

      streaming: while (!done()) {
        for (let n = offset; n < cycleFrames.length; n++) {
          if (!(await sendPaced(cycleFrames[n]))) break streaming;
        }
        if (offset === 0) {
          cycles++;
          bridgeFailures = 0;
          if (trouble) {
            trouble = null;
            opts.onTrouble?.(speakerId, null);
          }
        }
        if (lateOpening) {
          // A newly added room gets its first announcement from the start.
          // Pace silence up to the next group repetition, then use its clock.
          const boundary = nextCycle(epoch, t0 + i * FRAME_MS);
          while (t0 + (i + 1) * FRAME_MS <= boundary) {
            if (done() || !(await sendPaced(SILENT_FRAME))) break streaming;
          }
          t0 = boundary;
          i = 0;
          lateOpening = false;
        } else {
          for (let n = Math.max(0, offset - cycleFrames.length); n < gapFrames.length; n++) {
            if (done() || !(await sendPaced(gapFrames[n]))) break streaming;
          }
        }
        offset = 0;
      }
      await waitUnless(bridged ? BRIDGE_TAIL_MS : TAIL_MS, stopped);
      if (!stopped() && link.drained && !link.drained()) {
        throw new Error("channel closed or still had queued audio at the end");
      }
    } catch (err) {
      if (err instanceof SpeakerInUse) throw new TalkbackError(err.message, frames > 0);
      failure = (err as Error).message;
    } finally {
      await link.close(() => !!opts.handoffPending?.(speakerId));
    }
    // An asynchronous direct-send refusal must still surface on a clean exit.
    if (sink) await sink.settled();
    if (!failure || stopped()) break;
    if (bridged && ++bridgeFailures >= 2) {
      route.bridgeError ??= "repeated speaker channel failures";
    }
    await failed(failure);
  }

  // Never got as far as a first attempt (stopped before it began): still
  // counted, or the others would wait out the full sync window for nobody.
  reportFirst();

  // A deadline during recovery must never turn a silent room into success.
  // A deliberate Stop before playback is a cancellation, not a refusal.
  if (trouble || (!stopped() && cycles === 0)) {
    throw new TalkbackError(trouble ?? "deadline passed before a complete cycle", frames > 0);
  }
  return {
    cycles,
    frames,
    reconnects,
    ended,
    missed: [],
    direct: sink && frames > 0 ? 1 : 0,
    bridged: bridged && frames > 0 ? 1 : 0,
  };
}
