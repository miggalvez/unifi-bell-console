import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Exercise the real scheduler, SQLite state, pacing and channel ownership.
// Only the encoder and network endpoints are simulated.
const sim = vi.hoisted(() => ({
  mode: "drop" as "drop" | "refuse",
  attempts: [] as string[],
  stops: [] as string[],
  stopReply: undefined as Promise<void> | undefined,
  relayed: [] as string[],
  sent: { hall: 0, gym: 0 },
  trace: [] as { id: string; tag: number; index: number; at: number }[],
  slowRoom: undefined as { id: string; rtcMs: number; relayMs?: number } | undefined,
  closed: [] as string[], peersClosed: 0, encodeMs: 0, queued: false,
}));

function recordFrame(id: string, frame: Buffer) {
  sim.trace.push({ id, tag: frame.at(-1)!, index: frame[7], at: Date.now() });
}

vi.mock("node:child_process", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    spawn(_bin: string, args: string[]) {
      const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      // 24 synthetic ADTS frames, just over one second of sender time.
      const tag = args.some(a => a.includes("anullsrc")) ? 4 : args.some(a => a.includes("second")) ? 2 : args.some(a => a.includes("third")) ? 3 : 1;
      const frames = Array.from({ length: 24 }, (_, i) => Buffer.from([255, 241, 0, 0, 1, 32, 0, i, tag]));
      setTimeout(() => {
        proc.stdout.emit("data", Buffer.concat(frames));
        proc.emit("close", 0);
      }, sim.encodeMs);
      return proc;
    },
  };
});

vi.mock("@/lib/protect/private", () => ({
  PrivateSession: class {},
  getPrivateSession: () => ({ authHeaders: async () => ({ cookie: "test" }), invalidate() {},
    stopSpeakerStream: async (id: string) => { sim.stops.push(id); await sim.stopReply; },
  }),
}));

vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    default: class extends EventEmitter {
      static OPEN = 1;
      readyState = 1;
      speaker: string;
      constructor(url: string) {
        super();
        this.speaker = new URL(url).searchParams.get("speaker")!;
        const delay = sim.slowRoom?.id === this.speaker ? sim.slowRoom.relayMs : 0;
        setTimeout(() => this.emit("open"), delay ?? 0);
      }
      send(frame: Buffer) {
        sim.relayed.push(this.speaker);
        recordFrame(this.speaker, frame);
      }
      close() { this.readyState = 3; }
    },
  };
});

vi.mock("@/lib/protect/rtc-bridge", () => ({
  RtcBridge: class {
    async connected() {}
    close() { sim.peersClosed++; }
    async open(id: string) {
      sim.attempts.push(id);
      const slow = sim.slowRoom;
      if (slow?.id === id) {
        await new Promise(resolve => setTimeout(resolve, slow.rtcMs));
        if (slow.relayMs !== undefined) throw new Error("simulated channel open timeout");
      }
      let open = true;
      if (id === "hall" && sim.mode === "refuse") {
        // The channel opens, then Core closes it before audio starts.
        setTimeout(() => { open = false; }, 50);
      }
      return {
        isOpen: () => open,
        pending: () => sim.queued,
        send(frame: Buffer) {
          if (!open) throw new Error("the speaker's channel has closed");
          recordFrame(id, frame);
          if (id === "hall" || id === "gym") sim.sent[id]++;
          if (id === "hall" && sim.mode === "drop" && sim.sent.hall === 10) {
            // Frame 11 is due about 27 ms after the initial burst. Drop the
            // channel while the sender is asleep. A second opening would work.
            setTimeout(() => { open = false; }, 5);
          }
        },
        close() { sim.closed.push(id); open = false; },
      };
    }
  },
}));

const { db, schema } = await import("@/lib/db/client");
const { startAlert, stopAlert, tickAlert, alertStreamSettled } = await import("@/lib/alerts");
const { updateSystemState, getSystemState } = await import("@/lib/state");
const { triggerManualRun, WORKER_PLAYING } = await import("@/lib/scheduler/executor");
const { priorityPoll, recoverWorkerRecordings } = await import("@/lib/scheduler/priority-poll");
const { seedSpeaker, seedUser, seedTtsCue, insertClaimedRun, fakeProtectAdapter } = await import("./helpers");
const { claimRtcStream, prepareOtherSpeakerUse } = await import("@/lib/protect/speaker-stream");
const { getPrivateSession } = await import("@/lib/protect/private");
const { streamToSpeakers, streamLoopToSpeakers, BRIDGE_ARM_MS } = await import("@/lib/protect/talkback");

const userId = seedUser();
beforeEach(() => {
  vi.useFakeTimers();
  sim.attempts.length = sim.relayed.length = 0;
  sim.sent = { hall: 0, gym: 0 };
  sim.queued = false;
  sim.stops.length = 0;
  sim.stopReply = undefined;
  sim.slowRoom = undefined;
  sim.trace.length = sim.closed.length = sim.peersClosed = sim.encodeMs = 0;
  updateSystemState({ speakerBusyUntil: null, workerHeartbeatAt: Date.now() });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

async function run(mode: "drop" | "refuse", seconds: number) {
  sim.mode = mode;
  const job = streamLoopToSpeakers(["hall", "gym"], {
    files: ["synthetic.mp3"], rtc: true, until: Date.now() + seconds * 1000, shouldStop: () => false,
  });
  await vi.advanceTimersByTimeAsync((seconds + 15) * 1000);
  return job;
}

it("recovers a channel that closes during the pacing wait", async () => {
  await run("drop", 30);
  expect(sim.sent.hall > 10 || sim.relayed.includes("hall")).toBe(true);
});

it.each([0, 1])("rejoins the shared frame clock after a drop with a %s second gap", async gapSeconds => {
  const until = Date.now() + 20_000;
  const job = streamLoopToSpeakers(["hall", "gym"], {
    rtc: true, files: ["first"], until, gapSeconds, shouldStop: () => false,
  });
  await vi.advanceTimersByTimeAsync(25_000);
  expect((await job).missed).toEqual([]);
  expect(sim.attempts.filter(id => id === "hall")).toHaveLength(2);
  // Compare the same time interval after the recovered room's opening burst.
  const packets = (id: string) => sim.trace.filter(p => p.id === id && p.at > until - 8000 && p.at < until - 1000)
    .map(p => [p.at, p.tag, p.index]);
  expect(packets("gym").length).toBeGreaterThan(145);
  if (gapSeconds) expect(new Set(packets("gym").map(p => p[1]))).toEqual(new Set([1, 4]));
  expect(packets("hall")).toEqual(packets("gym"));
});

it("a recovered drill room waits for the group's next complete spoken tag", async () => {
  const job = streamLoopToSpeakers(["hall", "gym"], {
    rtc: true, files: ["first"], until: Date.now() + 20_000, shouldStop: () => false, rejoinAtCycleStart: true,
  });
  await vi.advanceTimersByTimeAsync(25_000);
  expect((await job).missed).toEqual([]);
  // Hall dropped on frame ten. Its first non-silent frame after that must
  // be the same opening that the uninterrupted gym is sending.
  const resumed = sim.trace.filter(p => p.id === "hall").slice(10);
  const first = resumed[0];
  expect(first).toMatchObject({ tag: 1, index: 0 });
  // The new channel sends its opening burst at the nominal boundary. The
  // running gym queued that frame 400 ms earlier. Subsequent sends match.
  const gymTags = sim.trace.filter(p => p.id === "gym" && p.index === 0);
  expect(gymTags.some(p => Math.abs(first.at - p.at - 400) <= 1)).toBe(true);
  for (const p of resumed.slice(12, 50)) expect(sim.trace).toContainEqual({ ...p, id: "gym" });
});

it("releases every completed WebRTC speaker at Protect", async () => {
  const reply = Promise.withResolvers<void>();
  sim.stopReply = reply.promise;
  let finished = false;
  const job = streamToSpeakers(["a", "b", "c", "d"], { rtc: true, file: "first" })
    .then(result => { finished = true; return result; });
  await vi.advanceTimersByTimeAsync(4000);
  expect(sim.stops.sort()).toEqual(["a", "b", "c", "d"]);
  expect(finished).toBe(false);
  reply.resolve();
  expect((await job).missed).toEqual([]);
});

it("serializes stop and reuse per speaker, including another process taking the room", async () => {
  const session = getPrivateSession();
  const claim = () => claimRtcStream("room", session, () => {});
  const first = await claim();
  expect(first.opened()).toBe(true);
  const reply = Promise.withResolvers<void>();
  sim.stopReply = reply.promise;
  const ending = first.release();
  let admitted = false;
  const incoming = claim().then(room => { admitted = true; return room; });
  await prepareOtherSpeakerUse("another-room", session);
  await vi.advanceTimersByTimeAsync(100);
  expect(admitted).toBe(false);
  expect(sim.stops).toEqual(["room"]);
  reply.resolve();
  await ending;
  await vi.advanceTimersByTimeAsync(100);
  const second = await incoming;
  expect(second.opened()).toBe(true);
  await first.release();
  expect(sim.stops).toEqual(["room"]);
  await prepareOtherSpeakerUse("room", session);
  await second.release();
  expect(sim.stops).toEqual(["room", "room"]);
});

it("a replaced room sends no further frames and cannot reconnect or release the successor", async () => {
  const until = Date.now() + 22_000;
  const job = streamLoopToSpeakers(["a", "b"], {
    rtc: true, files: ["first"], until, shouldStop: () => false,
  });
  await vi.advanceTimersByTimeAsync(2500);
  const sent = sim.trace.filter(p => p.id === "a").length;
  expect(sent).toBeGreaterThan(0);
  await prepareOtherSpeakerUse("a", getPrivateSession());
  await vi.advanceTimersByTimeAsync(23_000);
  expect((await job).missed).toEqual([expect.objectContaining({ speakerId: "a", partial: true })]);
  expect(sim.trace.filter(p => p.id === "a")).toHaveLength(sent);
  expect(sim.attempts.filter(id => id === "a")).toHaveLength(1);
  expect(sim.relayed).toEqual([]);
  expect(sim.stops.sort()).toEqual(["a", "b"]);
});

it("a second delivery leaves a room alone while another delivery is sounding in it", async () => {
  const sounding = streamLoopToSpeakers(["a", "b"], {
    rtc: true, files: ["first"], until: Date.now() + 12_000, shouldStop: () => false,
  });
  await vi.advanceTimersByTimeAsync(2500);
  const refused = expect(streamToSpeakers(["a"], { rtc: true, file: "second" })).rejects.toThrow("speaker already in use");
  await vi.advanceTimersByTimeAsync(1000);
  await refused;
  // No relay session on top of the open channel, and no release of the room
  // from under the delivery that owns it.
  expect(sim.relayed).toEqual([]);
  expect(sim.stops).toEqual([]);
  await vi.advanceTimersByTimeAsync(14_000);
  expect((await sounding).missed).toEqual([]);
  expect(sim.trace.some(p => p.id === "a" && p.tag === 2)).toBe(false);
  expect(sim.attempts).toEqual(["a", "b"]);
  expect(sim.stops.sort()).toEqual(["a", "b"]);
});

it("logs an unconfirmed stop and lets the next use proceed after its lease expires", async () => {
  const session = getPrivateSession();
  const room = await claimRtcStream("lost", session, () => {});
  expect(room.opened()).toBe(true);
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    sim.stopReply = Promise.reject(new Error("Protect unavailable"));
    await room.release();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("release"), "lost", expect.any(Error));
    let ready = false;
    const next = prepareOtherSpeakerUse("lost", session).then(() => { ready = true; });
    await vi.advanceTimersByTimeAsync(100);
    expect(ready).toBe(false);
    await vi.advanceTimersByTimeAsync(6000);
    await next;
    expect(sim.stops).toEqual(["lost"]);
  } finally { warning.mockRestore(); }
});

it("names a silent room if the deadline expires during recovery", async () => {
  const result = await run("refuse", 6);
  expect(sim.relayed).toEqual([]);
  expect(result.missed.map(m => m.speakerId)).toContain("hall");
});

it("tries the relay for the repeatedly refused room while leaving the healthy one alone", async () => {
  await run("refuse", 45);
  expect(sim.relayed).toContain("hall");
  expect(sim.relayed).not.toContain("gym");
  expect(sim.stops).toEqual(["gym"]);
});

it.each(["once", "repeat"])("aligns fresh and reused rooms for a %s override", async mode => {
  const first = streamLoopToSpeakers(["a", "b"], {
    rtc: true, files: ["first"], until: Date.now() + 60_000, shouldStop: () => false,
  });
  await vi.advanceTimersByTimeAsync(3100);
  const at = Date.now();
  const options = { rtc: true, override: true, files: ["second"] };
  const next = mode === "once" ? streamToSpeakers(["b", "c"], options) :
    streamLoopToSpeakers(["b", "c"], { ...options, until: at + 5500, shouldStop: () => false });
  await vi.advanceTimersByTimeAsync(8500);
  expect((await first).ended).toBe("stopped");
  expect((await next).missed).toEqual([]);
  const times = (id: string) => sim.trace.filter(p => p.id === id && p.tag === 2).map(p => p.at);
  expect(times("b")[0] - at).toBeGreaterThanOrEqual(BRIDGE_ARM_MS);
  expect(times("b").length).toBeGreaterThanOrEqual(mode === "once" ? 24 : 75);
  expect(times("b")).toEqual(times("c"));
  expect(sim.attempts).toEqual(["a", "b", "c"]);
  expect(sim.closed.sort()).toEqual(["a", "b", "c"]);
});

describe.each(["Play once", "repeat"])("%s emergency takeover", mode => {
  it.each([
    { path: "WebRTC", rtcMs: 850, relayMs: undefined, lateStart: 1850 },
    { path: "relay fallback", rtcMs: 4900, relayMs: 4900, lateStart: 10_200 },
  ])("starts ready rooms promptly and plays from frame zero on late $path", async ({ rtcMs, relayMs, lateStart }) => {
    const readyRooms = ["a", "b", "c"];
    const targets = [...readyRooms, "d"];
    const old = streamLoopToSpeakers(readyRooms, {
      rtc: true, files: ["first"], until: Date.now() + 60_000, shouldStop: () => false,
    });
    await vi.advanceTimersByTimeAsync(3100);
    expect(new Set(sim.trace.map(p => p.id))).toEqual(new Set(readyRooms));
    sim.slowRoom = { id: "d", rtcMs, relayMs };
    const at = Date.now();
    const options = { rtc: true, override: true, files: ["second"] };
    const next = mode === "Play once" ? streamToSpeakers(targets, options) :
      streamLoopToSpeakers(targets, { ...options, until: at + 14_000, shouldStop: () => false });
    await vi.advanceTimersByTimeAsync(18_000);
    expect((await old).ended).toBe("stopped");
    expect((await next).missed).toEqual([]);

    const packets = (id: string) => sim.trace.filter(p => p.id === id && p.tag === 2);
    const readyTimes = packets("a").map(p => p.at);
    const readyDelay = readyTimes[0] - at;
    expect(readyDelay).toBeLessThanOrEqual(1000);
    for (const id of readyRooms) expect(packets(id).map(p => p.at)).toEqual(readyTimes);
    expect(packets("d")[0].at - at).toBe(lateStart);
    if (mode === "repeat") {
      const nextOpening = packets("d")[24];
      expect(packets("a").some(p => p.index === 0 && Math.abs(p.at - nextOpening.at) <= 1)).toBe(true);
    }
    const cycle = Array.from({ length: 24 }, (_, i) => i);
    const expected = mode === "Play once" ? cycle : [...cycle, ...cycle];
    for (const id of targets) {
      const indices = packets(id).map(p => p.index);
      expect(mode === "Play once" ? indices : indices.slice(0, expected.length)).toEqual(expected);
    }
  });
});

it("only recovers unfinished worker recordings created before startup", () => {
  const cutoff = Date.now();
  const run = (overrides: Partial<typeof schema.scheduledRuns.$inferInsert>) =>
    insertClaimedRun({ createdAt: cutoff - 1, status: "EXECUTING", ...overrides });
  const old = [run({ resultMessage: WORKER_PLAYING }), run({ source: "EMERGENCY", cueName: "Drill (sounding continuously)" })];
  const keep = [run({ createdAt: cutoff, resultMessage: WORKER_PLAYING }), run({ source: "EMERGENCY", cueName: "Play once" }),
    run({ status: "SUCCESS", resultMessage: WORKER_PLAYING })];
  recoverWorkerRecordings(cutoff);
  const rows = db.select().from(schema.scheduledRuns).all();
  expect(rows.filter(r => old.includes(r.id)).map(r => r.status)).toEqual(["DELIVERY_UNCERTAIN", "DELIVERY_UNCERTAIN"]);
  expect(rows.filter(r => keep.includes(r.id)).map(r => r.status)).toEqual(["EXECUTING", "EXECUTING", "SUCCESS"]);
});

it("keeps manual playback, two successive repeating alerts and Stop on the worker's four original channels", async () => {
  vi.stubEnv("PROTECT_TALKBACK_RTC", "true");
  vi.stubEnv("PROTECT_TALKBACK_RTC_LOOPS", "true");
  const adapter = fakeProtectAdapter();
  const poll = priorityPoll(adapter);

  db.delete(schema.speakers).run();
  for (const name of ["A", "B", "C", "D"]) seedSpeaker(name);
  function cue(name: string) {
    const now = Date.now();
    const file = db.insert(schema.audioFiles).values({ name, storedName: name + ".mp3", sizeBytes: 1000,
      durationMs: 20_000, createdAt: now }).returning().get();
    return db.insert(schema.soundCues).values({ name, deliveryMethod: "PROTECT_TALKBACK_AUDIO",
      audioFileId: file.id, estimatedDurationMs: 20_000, isEmergency: true, createdAt: now, updatedAt: now }).returning().get();
  }
  const second = cue("second"), third = cue("third");
  const manual = triggerManualRun(adapter, {
    source: "MANUAL", requestedBy: userId, localDate: "2026-12-08", localTime: "10:00",
    audioFile: { name: "first", path: "first.mp3" },
  });
  poll();
  // Interrupt during the first recording, 160 ms into its playback.
  await vi.advanceTimersByTimeAsync(BRIDGE_ARM_MS + 160);
  sim.encodeMs = 50;
  startAlert({ cueId: second.id, userId });
  poll();
  await vi.advanceTimersByTimeAsync(250);
  expect((await manual).outcome.status).toBe("PARTIAL");
  startAlert({ cueId: third.id, userId });
  poll();
  await vi.advanceTimersByTimeAsync(300);
  expect(getSystemState().speakerBusyUntil!).toBeGreaterThan(Date.now() + 60_000);
  expect(sim.stops).toEqual([]);
  // A one-time interruption must resume the still-active repeat on the same
  // channels. The operator can also stop or replace it while it is playing.
  const once = triggerManualRun(adapter, {
    source: "EMERGENCY", requestedBy: userId, localDate: "2026-12-08", localTime: "10:00",
    audioFile: { name: "first", path: "first.mp3" },
  });
  poll();
  await vi.advanceTimersByTimeAsync(1250);
  expect((await once).outcome.status).toBe("SUCCESS");
  poll();
  await vi.advanceTimersByTimeAsync(350);
  expect(getSystemState().alertCueId).toBe(third.id);
  stopAlert(userId);
  await vi.advanceTimersByTimeAsync(150);
  await alertStreamSettled();
  expect(sim.attempts).toHaveLength(4);
  for (const id of sim.attempts) {
    const packets = sim.trace.filter(x => x.id === id);
    const sounds = packets.map(x => x.tag).filter(tag => tag !== 7); // silent handoff frames end in 07
    expect(sounds.filter((tag, i) => tag !== sounds[i - 1])).toEqual([1, 2, 3, 1, 3]);
    for (const tag of [2, 3]) {
      const i = packets.findIndex(x => x.tag === tag);
      expect(packets[i].at - packets[i - 1].at).toBeLessThanOrEqual(44);
      expect(packets[i + 1].at - packets[i].at).toBeGreaterThanOrEqual(41);
    }
  }
  expect(sim.closed).toHaveLength(4);
  expect(sim.stops.sort()).toEqual(["spk-A", "spk-B", "spk-C", "spk-D"]);
  expect(sim.peersClosed).toBe(1);
});

it("web fallback owns an unclaimed recording exactly once even if the worker returns", async () => {
  vi.stubEnv("PROTECT_TALKBACK_RTC", "true");
  const adapter = fakeProtectAdapter();
  const poll = priorityPoll(adapter);
  if (db.select().from(schema.speakers).all().length === 0) seedSpeaker("E");
  const manual = triggerManualRun(adapter, { source: "MANUAL", requestedBy: userId,
    localDate: "2026-12-08", localTime: "10:00", audioFile: { name: "first", path: "first.mp3" } });
  await vi.advanceTimersByTimeAsync(800);
  poll();
  await vi.advanceTimersByTimeAsync(5000);
  expect((await manual).outcome.status).toBe("SUCCESS");
  expect(sim.attempts.length).toBe(db.select().from(schema.speakers).all().length);
});
it("Stop wins over a replacement still encoding and nothing stale restarts", async () => {
  let replace = false;
  let stop = false;
  const first = streamLoopToSpeakers(["a"], {
    rtc: true, files: ["first"], until: Date.now() + 60_000, shouldStop: () => replace || stop,
    handoffPending: () => replace && !stop,
  });
  await vi.advanceTimersByTimeAsync(3000);
  replace = true;
  sim.encodeMs = 700;
  const next = streamLoopToSpeakers(["a"], {
    rtc: true, override: true, files: ["second"], until: Date.now() + 60_000, shouldStop: () => stop,
  });
  await vi.advanceTimersByTimeAsync(350);
  stop = true;
  await vi.advanceTimersByTimeAsync(5000);
  expect((await first).ended).toBe("stopped");
  expect((await next).ended).toBe("stopped");
  expect(sim.trace.some(x => x.tag === 2)).toBe(false);
  expect(sim.closed).toEqual(["a"]);
});

it("a newer replacement wins even when an older encode finishes last", async () => {
  const first = streamLoopToSpeakers(["a"], {
    rtc: true, files: ["first"], until: Date.now() + 60_000, shouldStop: () => false,
  });
  await vi.advanceTimersByTimeAsync(3000);
  sim.encodeMs = 400;
  const slow = streamLoopToSpeakers(["a"], {
    rtc: true, override: true, files: ["second"], until: Date.now() + 60_000, shouldStop: () => false,
  });
  sim.encodeMs = 10;
  const fast = streamToSpeakers(["a"], { rtc: true, override: true, file: "third" });
  await vi.advanceTimersByTimeAsync(3000);
  expect((await first).ended).toBe("stopped");
  expect((await slow).ended).toBe("stopped");
  expect((await fast).sent).toEqual([24]);
  expect(sim.trace.some(x => x.tag === 2)).toBe(false);
  expect(sim.attempts).toEqual(["a"]);
  expect(sim.closed).toEqual(["a"]);
});

it("runs four simulated speakers for 15 minutes on the same clock", async () => {
  const job = streamLoopToSpeakers(["a", "b", "c", "d"], {
    rtc: true, files: ["first"], until: Date.now() + 900_000, shouldStop: () => false,
  });
  await vi.advanceTimersByTimeAsync(905_000);
  const result = await job;
  expect(result.missed).toEqual([]);
  expect(result.bridged).toBe(4);
  expect(sim.trace.length).toBeGreaterThan(84_000);
  const times = (id: string) => sim.trace.filter(x => x.id === id).map(x => x.at);
  const first = times("a");
  for (const id of ["b", "c", "d"]) expect(times(id)).toEqual(first);
  expect(sim.attempts).toHaveLength(4);
  expect(sim.closed).toHaveLength(4);
}, 15_000);

it("reports an interrupted cycle as partial when there is no time to recover", async () => {
  const result = await run("drop", 5);
  expect(result.missed).toEqual([expect.objectContaining({ speakerId: "hall", partial: true })]);
});

it("publishes a room failure immediately and clears it only after a complete cycle", async () => {
  sim.mode = "drop";
  const changes: [string, string | null][] = [];
  const job = streamLoopToSpeakers(["hall", "gym"], {
    rtc: true, files: ["first"], until: Date.now() + 20_000, shouldStop: () => false,
    onTrouble: (id, problem) => changes.push([id, problem]),
  });
  await vi.advanceTimersByTimeAsync(3000);
  expect(changes).toEqual([["hall", expect.stringMatching(/closed/)]]);
  await vi.advanceTimersByTimeAsync(21_000);
  expect((await job).missed).toEqual([]);
  expect(changes.at(-1)).toEqual(["hall", null]);
});

it("does not replay a recording whose last bytes are still queued at close", async () => {
  sim.queued = true;
  const result = streamToSpeakers(["a"], { rtc: true, file: "first" }).catch(err => err);
  await vi.advanceTimersByTimeAsync(6000);
  expect(await result).toMatchObject({ transmitted: true, retryable: false });
  expect(sim.attempts).toEqual(["a"]);
  expect(sim.relayed).toEqual([]);
});

it.each(["relay", "native speech"])("releases a bell channel for an incompatible %s successor", async transport => {
  vi.stubEnv("PROTECT_TALKBACK_RTC", "true");
  vi.stubEnv("PROTECT_TALKBACK_RTC_LOOPS", String(transport === "native speech"));
  db.delete(schema.speakers).run();
  seedSpeaker("A");
  const adapter = fakeProtectAdapter();
  const poll = priorityPoll(adapter);
  const now = Date.now();
  const file = db.insert(schema.audioFiles).values({ name: transport, storedName: `${transport}.mp3`, sizeBytes: 10,
    durationMs: 3000, createdAt: now }).returning().get();
  const cueId = transport === "native speech" ? seedTtsCue("Spoken alert") : db.insert(schema.soundCues).values({
    name: "Relay repeat", deliveryMethod: "PROTECT_TALKBACK_AUDIO", audioFileId: file.id,
    estimatedDurationMs: 3000, isEmergency: true, createdAt: now, updatedAt: now,
  }).returning().get().id;
  const manual = triggerManualRun(adapter, { source: "MANUAL", requestedBy: userId, localDate: "2026-12-08", localTime: "10:00",
    audioFile: { name: "first", path: "first.mp3" } });
  poll();
  await vi.advanceTimersByTimeAsync(BRIDGE_ARM_MS + 160);
  startAlert({ cueId, userId });
  poll();
  await vi.advanceTimersByTimeAsync(150);
  expect(sim.closed).toEqual(["spk-A"]);
  expect(sim.trace.some(p => p.tag === 7)).toBe(false);
  expect((await manual).outcome.status).toBe("PARTIAL");
  await vi.advanceTimersByTimeAsync(500);
  if (transport === "relay") expect(sim.relayed.length).toBeGreaterThan(0);
  else expect(adapter.speak).toHaveBeenCalled();
  stopAlert(userId);
  await vi.advanceTimersByTimeAsync(2000);
  await alertStreamSettled();
});

it.each(["expiry", "Stop", "replacement"])("handles %s during a Play once recording", async event => {
  vi.stubEnv("PROTECT_TALKBACK_RTC", "true");
  db.delete(schema.speakers).run();
  seedSpeaker("A");
  const adapter = fakeProtectAdapter();
  startAlert({ cueId: seedTtsCue(`Repeat before ${event}`), userId });
  updateSystemState({ alertUntil: Date.now() + 1300 });
  const once = triggerManualRun(adapter, { source: "EMERGENCY", requestedBy: userId, localDate: "2026-12-08", localTime: "10:00",
    audioFile: { name: "first", path: "first.mp3" } });
  priorityPoll(adapter)();
  await vi.advanceTimersByTimeAsync(1150);
  expect(await tickAlert(adapter)).toBe("waiting");
  expect(adapter.speak).not.toHaveBeenCalled();
  if (event === "Stop") stopAlert(userId);
  if (event === "replacement") startAlert({ cueId: seedTtsCue("new repeat"), userId });
  await vi.advanceTimersByTimeAsync(300);
  if (event === "expiry") {
    expect(await tickAlert(adapter)).toBe("waiting");
    expect(adapter.speak).not.toHaveBeenCalled();
  }
  await vi.advanceTimersByTimeAsync(3500);
  expect((await once).outcome.status).toBe(event === "expiry" ? "SUCCESS" : "PARTIAL");
  if (event === "expiry") expect(await tickAlert(adapter)).toBe("expired");
  stopAlert(userId);
});

it("finishes the one-time relay recording when the repeat expires with both switches off", async () => {
  vi.stubEnv("PROTECT_TALKBACK_RTC", "false");
  vi.stubEnv("PROTECT_TALKBACK_RTC_LOOPS", "false");
  db.delete(schema.speakers).run();
  seedSpeaker("A");
  startAlert({ cueId: seedTtsCue("Expiring relay repeat"), userId });
  updateSystemState({ alertUntil: Date.now() + 700 });
  const adapter = fakeProtectAdapter();
  const once = triggerManualRun(adapter, { source: "EMERGENCY", requestedBy: userId, localDate: "2026-12-08", localTime: "10:00",
    audioFile: { name: "first", path: "first.mp3" } });
  await vi.advanceTimersByTimeAsync(750);
  expect(await tickAlert(adapter)).toBe("expired");
  await vi.advanceTimersByTimeAsync(2500);
  expect((await once).outcome.status).toBe("SUCCESS");
  expect(sim.relayed).toHaveLength(24);
  expect(sim.attempts).toEqual([]);
});

it.each(["expired", "manual"] as const)("honors a %s stop from another process during web fallback", async reason => {
  vi.stubEnv("PROTECT_TALKBACK_RTC", "true");
  db.delete(schema.speakers).run();
  seedSpeaker("A");
  const adapter = fakeProtectAdapter();
  startAlert({ cueId: seedTtsCue(`Repeat before web fallback: ${reason}`), userId });
  updateSystemState({ alertUntil: Date.now() + 1800 });
  const once = triggerManualRun(adapter, {
    source: "EMERGENCY", requestedBy: userId, localDate: "2026-12-08", localTime: "10:00",
    audioFile: { name: "first", path: "first.mp3" },
  });
  // Let the web process claim the request and send the opening frames.
  await vi.advanceTimersByTimeAsync(1850);
  expect(sim.trace.length).toBeGreaterThan(0);
  // A returning worker sees the shared repeat, without the web process's
  // in-memory Play once marker. Exercise its persisted stop/expiry operation.
  stopAlert(reason === "expired" ? null : userId, reason);
  expect(getSystemState().alertCueId).toBeNull();
  await vi.advanceTimersByTimeAsync(3500);
  expect((await once).outcome.status).toBe(reason === "expired" ? "SUCCESS" : "PARTIAL");
  if (reason === "expired") expect(sim.trace).toHaveLength(24);
});
