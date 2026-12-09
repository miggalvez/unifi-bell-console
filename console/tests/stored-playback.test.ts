import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { db, schema, sqlite } from "@/lib/db/client";
import type { ProtectAdapter } from "@/lib/protect/adapter";
import { PrivateSession, type PrivateSpeaker, type RingtoneFile } from "@/lib/protect/private";
import { streamToSpeakers, TalkbackError } from "@/lib/protect/talkback";
import { executeClaimedRun, triggerManualRun } from "@/lib/scheduler/executor";
import { TALKBACK_RECOVERY_MS } from "@/lib/speaker-lock";
import { getSetting, getSystemState, setSetting, updateSystemState } from "@/lib/state";
import {
  COPIES_SETTING,
  classifyAnswer,
  playStored,
  readCopies,
  summarizeStored,
  syncStoredCopies,
  type StoredCopy,
} from "@/lib/stored-playback";
import { fakeProtectAdapter, heardEverywhere, insertClaimedRun, seedEvent, seedPlan, seedSpeaker, seedTtsCue, seedUser } from "./helpers";

// Never the real streamer: these tests are about when the stream is used.
vi.mock("@/lib/protect/talkback", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/protect/talkback")>();
  return { ...actual, streamToSpeakers: vi.fn() };
});
const streamMock = vi.mocked(streamToSpeakers);

const TESTED = "7.4.114/1.0.8";
const RING = "11111111-aaaa-bbbb-cccc-000000000001.mp3";
const TWIN = "11111111-aaaa-bbbb-cccc-000000000001.ogg";
const SOMEONE_ELSES = "somebody-elses-door-chime.mp3";

const dir = mkdtempSync(join(tmpdir(), "stored-playback-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function soundFile(name: string, content: string): { path: string; sha256: string } {
  const path = join(dir, name);
  writeFileSync(path, content);
  return { path, sha256: createHash("sha256").update(content).digest("hex") };
}
const bell = soundFile("school-bell.mp3", "the school bell");
const chime = soundFile("chime.mp3", "an announcement chime");

const hall = "5700A1";
const office = "5700A2";
const someone = seedUser();
seedSpeaker(hall, "Hall");
seedSpeaker(office, "Office");
const HALL = `spk-${hall}`;
const OFFICE = `spk-${office}`;

/** A speaker as Protect's own API describes it, ready to play the stored bell. */
function inProtect(mac: string, over: Partial<PrivateSpeaker> = {}): PrivateSpeaker {
  return {
    id: `spk-${mac}`,
    mac,
    name: mac === hall ? "Hall" : "Office",
    state: "CONNECTED",
    firmwareVersion: "1.0.8",
    audioList: [RING],
    ...over,
  };
}

function rememberCopy(over: Partial<StoredCopy> = {}): void {
  setSetting(COPIES_SETTING, [
    { sha256: bell.sha256, ringtoneId: RING, siblingIds: [TWIN], sourcePath: bell.path, assignedAt: Date.now() - 600_000, ...over },
  ]);
}

function protectIs(version: string): void {
  db.delete(schema.protectVersions).run();
  db.insert(schema.protectVersions).values({ seenAt: Date.now(), protectVersion: version }).run();
}

function bellRun(over: Partial<typeof schema.scheduledRuns.$inferInsert> = {}): number {
  return insertClaimedRun({
    deliveryMethod: "PROTECT_TALKBACK_AUDIO",
    webhookId: null,
    audioPath: bell.path,
    estimatedDurationMs: 8_000,
    targetMacs: JSON.stringify([hall, office]),
    source: "SCHEDULE",
    cueName: "School Bell",
    ...over,
  });
}

function runRow(id: number) {
  return db.select().from(schema.scheduledRuns).where(eq(schema.scheduledRuns.id, id)).get()!;
}

/** Scripts each speaker's answers to the play command, in order; the last one repeats. */
function answers(script: Record<string, ({ status: number; ms: number } | Error)[]>) {
  const left = Object.fromEntries(Object.entries(script).map(([k, v]) => [k, [...v]]));
  return vi.fn(async (speakerId: string) => {
    const queue = left[speakerId];
    if (!queue || queue.length === 0) throw new Error(`no scripted answer for ${speakerId}`);
    const next = queue.length > 1 ? queue.shift()! : queue[0];
    if (next instanceof Error) throw next;
    return next;
  });
}

/** What Protect says its own version is, when a bell asks. */
const versionIs = (v: string) => vi.fn().mockResolvedValue({ status: 200, ms: 20, body: { applicationVersion: v } });

/** The shared fake, on the tested Protect version unless a test says otherwise. */
function adapterFor(overrides: Partial<ProtectAdapter> = {}): ProtectAdapter {
  return fakeProtectAdapter({ metaInfo: versionIs("7.4.114"), ...overrides });
}

const YES = { status: 200, ms: 240 };
const NO = { status: 500, ms: 60 };

function asked(adapter: ProtectAdapter): string[] {
  return vi.mocked(adapter.playStoredAudio).mock.calls.map((c) => c[0]);
}

function netError(code: string): Error {
  const cause = Object.assign(new Error(code), { code });
  return Object.assign(new TypeError("fetch failed"), { cause });
}

const STREAMED = "streamed 314/314 frames (no delivery confirmation available)";

beforeEach(() => {
  process.env.PROTECT_STORED_PLAYBACK = "true";
  process.env.PROTECT_STORED_PLAYBACK_TESTED = TESTED;
  db.delete(schema.scheduledRuns).run();
  db.delete(schema.settings).run();
  updateSystemState({ speakerBusyUntil: null, alertCueId: null, drillSequenceId: null });
  protectIs("7.4.114");
  rememberCopy();
  streamMock.mockReset();
  streamMock.mockImplementation(async (ids) => heardEverywhere(ids, 314));
});

afterEach(() => {
  delete process.env.PROTECT_STORED_PLAYBACK;
  delete process.env.PROTECT_STORED_PLAYBACK_TESTED;
  vi.useRealTimers();
});

/**
 * Lets a run's waits (the two seconds before a second try, the limit on a read)
 * pass without waiting for them. With `clock`, the time of day moves with them.
 */
async function throughTheRetryWait<T>(start: () => Promise<T>, clock = false): Promise<T> {
  vi.useFakeTimers({ toFake: clock ? ["setTimeout", "clearTimeout", "Date"] : ["setTimeout", "clearTimeout"] });
  let done = false;
  const p = start().finally(() => {
    done = true;
  });
  while (!done) await vi.advanceTimersByTimeAsync(500);
  return p;
}

describe("a claimed bell when emergency priority changes", () => {
  afterEach(() => vi.unstubAllEnvs());

  const repeatId = seedTtsCue("Emergency");
  function activateRepeat() {
    updateSystemState({ alertCueId: repeatId, alertStartedAt: Date.now(), alertUntil: Date.now() + 60_000 });
  }
  function storedAdapter() {
    return adapterFor({
      listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office)]),
      playStoredAudio: vi.fn().mockResolvedValue(YES),
    });
  }

  it.each([false, true])("checks priority before planning a stored bell only with RTC enabled (%s)", async enabled => {
    vi.stubEnv("PROTECT_TALKBACK_RTC", String(enabled));
    vi.stubEnv("PROTECT_TALKBACK_RTC_LOOPS", "false");
    const adapter = storedAdapter();
    activateRepeat();
    const result = await executeClaimedRun(adapter, bellRun());
    expect(result.status).toBe(enabled ? "FAILED" : "SUCCESS");
    expect(adapter.listPrivateSpeakers).toHaveBeenCalledTimes(enabled ? 0 : 1);
    expect(adapter.playStoredAudio).toHaveBeenCalledTimes(enabled ? 0 : 2);
  });

  it("stands down if an alert begins while checking stored copies", async () => {
    vi.stubEnv("PROTECT_TALKBACK_RTC", "true");
    const adapter = storedAdapter();
    vi.mocked(adapter.listPrivateSpeakers).mockImplementationOnce(async () => {
      activateRepeat();
      return [inProtect(hall), inProtect(office)];
    });
    expect(await executeClaimedRun(adapter, bellRun())).toMatchObject({ status: "FAILED", message: "stood down for an emergency" });
    expect(adapter.playStoredAudio).not.toHaveBeenCalled();
    expect(streamMock).not.toHaveBeenCalled();
  });

  it("abandons a retry and preserves the new emergency's speaker claim", async () => {
    vi.stubEnv("PROTECT_TALKBACK_RTC", "true");
    vi.stubEnv("PROTECT_STORED_PLAYBACK", "false");
    const emergencyClaim = Date.now() + 120_000;
    streamMock.mockImplementationOnce(async () => {
      activateRepeat();
      updateSystemState({ speakerBusyUntil: emergencyClaim });
      throw new TalkbackError("speaker busy", false, { retryable: true });
    });
    const result = await throughTheRetryWait(() => executeClaimedRun(adapterFor(), bellRun()));
    expect(result).toMatchObject({ status: "FAILED", message: "superseded before playback" });
    expect(streamMock).toHaveBeenCalledTimes(1);
    expect(getSystemState().speakerBusyUntil).toBe(emergencyClaim);
  });

  it("observes an emergency during streamed playback and records the partial delivery", async () => {
    vi.stubEnv("PROTECT_TALKBACK_RTC", "true");
    vi.stubEnv("PROTECT_STORED_PLAYBACK", "false");
    streamMock.mockImplementationOnce(async (ids, opts) => {
      expect(opts.shouldStop?.()).toBe(false);
      activateRepeat();
      expect(opts.shouldStop?.()).toBe(true);
      return { ...heardEverywhere(ids, 10), frames: 100, interrupted: true };
    });
    expect(await executeClaimedRun(adapterFor(), bellRun())).toMatchObject({ status: "PARTIAL" });
  });

  it("clears Play once after a database error so the next scheduled bell rings", async () => {
    vi.stubEnv("PROTECT_TALKBACK_RTC", "true");
    const adapter = storedAdapter();
    sqlite.exec("CREATE TEMP TRIGGER fail_claim BEFORE UPDATE OF speaker_busy_until ON system_state BEGIN SELECT RAISE(ABORT, 'test claim failed'); END");
    try {
      await expect(executeClaimedRun(adapter, bellRun({ source: "EMERGENCY" }))).rejects.toThrow();
    } finally {
      sqlite.exec("DROP TRIGGER fail_claim");
    }
    expect((await executeClaimedRun(adapter, bellRun())).status).toBe("SUCCESS");
    expect(adapter.playStoredAudio).toHaveBeenCalledTimes(2);
  });
});

// A data-channel stream records which delivery holds each speaker, and Protect
// keeps that speaker's stream open until it is told to stop. A stream whose
// process died leaves both behind. With either WebRTC switch on, the next bell
// clears them first, and whatever Protect answers, the bell still rings.
describe("a stored bell for a speaker an earlier data-channel stream left claimed", () => {
  const claimKey = `rtcStreamOwner/${HALL}`;
  const leftBehind = { token: "left-by-an-earlier-stream" };
  let stop: MockInstance<PrivateSession["stopSpeakerStream"]>;

  beforeEach(() => {
    stop = vi.spyOn(PrivateSession.prototype, "stopSpeakerStream").mockResolvedValue();
    setSetting(claimKey, leftBehind);
  });
  afterEach(() => {
    stop.mockRestore();
    vi.unstubAllEnvs();
  });

  function storedAdapter() {
    return adapterFor({
      listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office)]),
      playStoredAudio: vi.fn().mockResolvedValue(YES),
    });
  }

  it.each(["PROTECT_TALKBACK_RTC", "PROTECT_TALKBACK_RTC_LOOPS"])(
    "with %s on, has Protect release that speaker before any room is told to play",
    async (flag) => {
      vi.stubEnv(flag, "true");
      const adapter = storedAdapter();

      expect((await executeClaimedRun(adapter, bellRun())).status).toBe("SUCCESS");

      expect(stop.mock.calls.map((c) => c[0])).toEqual([HALL]);
      const firstPlay = Math.min(...vi.mocked(adapter.playStoredAudio).mock.invocationCallOrder);
      expect(stop.mock.invocationCallOrder[0]).toBeLessThan(firstPlay);
      expect(asked(adapter).sort()).toEqual([HALL, OFFICE]);
      expect(getSetting(claimKey, null)).toBeNull();
    },
  );

  it("still rings every room when Protect does not confirm the release, after a wait of a few seconds", async () => {
    vi.stubEnv("PROTECT_TALKBACK_RTC", "true");
    stop.mockRejectedValue(new Error("Protect unavailable"));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const adapter = storedAdapter();
      const began = Date.now();

      const outcome = await throughTheRetryWait(() => executeClaimedRun(adapter, bellRun()), true);

      expect(outcome.status).toBe("SUCCESS");
      expect(asked(adapter).sort()).toEqual([HALL, OFFICE]);
      // One attempt only: a repeated stop could silence whatever plays next.
      expect(stop).toHaveBeenCalledTimes(1);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("release"), HALL, expect.any(Error));
      expect(Date.now() - began).toBeLessThan(10_000);
      expect(getSetting(claimKey, null)).toBeNull();
    } finally {
      warning.mockRestore();
    }
  });

  it("leaves the claim and the speaker alone with both switches off", async () => {
    const adapter = storedAdapter();

    expect((await executeClaimedRun(adapter, bellRun())).status).toBe("SUCCESS");

    expect(stop).not.toHaveBeenCalled();
    expect(asked(adapter).sort()).toEqual([HALL, OFFICE]);
    expect(getSetting(claimKey, null)).toEqual(leftBehind);
  });
});

describe("an ordinary bell rung from the speakers' own storage", () => {
  it("is streamed exactly as before while the switch is off", async () => {
    delete process.env.PROTECT_STORED_PLAYBACK;
    const adapter = adapterFor({ listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office)]) });
    const id = bellRun();
    const outcome = await executeClaimedRun(adapter, id);

    expect(outcome.status).toBe("SUCCESS");
    expect(runRow(id).resultMessage).toBe(STREAMED);
    expect(streamMock).toHaveBeenCalledTimes(1);
    expect(adapter.listPrivateSpeakers).not.toHaveBeenCalled();
    expect(adapter.playStoredAudio).not.toHaveBeenCalled();
  });

  it("every speaker accepts: SUCCESS, each asked once, nothing streamed", async () => {
    const adapter = adapterFor({ listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office)]) });
    const id = bellRun();
    const outcome = await executeClaimedRun(adapter, id);

    expect(outcome.status).toBe("SUCCESS");
    expect(runRow(id).httpStatus).toBe(200);
    expect(runRow(id).resultMessage).toBe("played from the speakers' own storage — all 2 speakers accepted");
    expect(vi.mocked(adapter.playStoredAudio).mock.calls.map((c) => [c[0], c[1]]).sort()).toEqual([
      [HALL, RING],
      [OFFICE, RING],
    ]);
    expect(streamMock).not.toHaveBeenCalled();
  });

  it("keeps the speakers claimed for the bell's whole length, counted from when the last speaker answered", async () => {
    // The answer is all the console gets, and the sound starts when it comes.
    // A speaker that answers late starts late, so the claim made before the
    // bell (its length from the moment of the claim) would end under it.
    const slow = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 300));
      return YES;
    });
    const adapter = adapterFor({
      listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office)]),
      playStoredAudio: slow,
    });
    await executeClaimedRun(adapter, bellRun());
    const answeredAt = Date.now();
    // 8 s of bell, then the same recovery window a streamed bell gets.
    expect(getSystemState().speakerBusyUntil ?? 0).toBeGreaterThanOrEqual(answeredAt + 8_000 + TALKBACK_RECOVERY_MS - 100);
  });

  it("a manual play of the bell's sound uses the stored copy too", async () => {
    const adapter = adapterFor({ listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office)]) });
    const id = bellRun({ source: "MANUAL" });
    expect((await executeClaimedRun(adapter, id)).status).toBe("SUCCESS");
    expect(asked(adapter).sort()).toEqual([HALL, OFFICE]);
    expect(streamMock).not.toHaveBeenCalled();
  });

  it("one speaker refuses, then accepts: only that speaker is asked again", async () => {
    const adapter = adapterFor({
      listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office)]),
      playStoredAudio: answers({ [HALL]: [YES], [OFFICE]: [NO, YES] }),
    });
    const id = bellRun();
    const outcome = await throughTheRetryWait(() => executeClaimedRun(adapter, id));

    expect(outcome.status).toBe("SUCCESS");
    // The no-double-bell property, per speaker: Hall said yes and is left alone.
    expect(asked(adapter).filter((s) => s === HALL)).toHaveLength(1);
    expect(asked(adapter).filter((s) => s === OFFICE)).toHaveLength(2);
    expect(runRow(id).resultMessage).toMatch(
      /^played from the speakers' own storage — all 2 speakers accepted — Office accepted on the second try, \d+\.\ds after the others$/,
    );
    expect(streamMock).not.toHaveBeenCalled();
  });

  it("one speaker refuses twice: PARTIAL naming it, and no stream on top of the rooms that rang", async () => {
    const adapter = adapterFor({
      listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office)]),
      playStoredAudio: answers({ [HALL]: [YES], [OFFICE]: [NO] }),
    });
    const id = bellRun();
    const outcome = await throughTheRetryWait(() => executeClaimedRun(adapter, id));

    expect(outcome.status).toBe("PARTIAL");
    expect(runRow(id).resultMessage).toBe(
      "1 of 2 speakers missed it: Office (refused its stored copy twice: HTTP 500)" +
        " — played from the speakers' own storage, 1 of 2 speakers accepted",
    );
    expect(asked(adapter).filter((s) => s === HALL)).toHaveLength(1);
    expect(asked(adapter).filter((s) => s === OFFICE)).toHaveLength(2);
    expect(streamMock).not.toHaveBeenCalled();
  });

  it("every speaker refuses twice: the bell is streamed instead, and says why", async () => {
    const adapter = adapterFor({
      listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office)]),
      playStoredAudio: answers({ [HALL]: [NO], [OFFICE]: [NO] }),
    });
    const id = bellRun();
    const outcome = await throughTheRetryWait(() => executeClaimedRun(adapter, id));

    expect(outcome.status).toBe("SUCCESS");
    expect(asked(adapter)).toHaveLength(4);
    expect(streamMock).toHaveBeenCalledTimes(1);
    expect(streamMock.mock.calls[0][0].slice().sort()).toEqual([HALL, OFFICE]);
    expect(runRow(id).resultMessage).toBe(`${STREAMED} — every speaker refused its stored copy twice (HTTP 500)`);
  });

  it("every speaker refuses twice: the stream that follows has the speakers for its own full length", async () => {
    const adapter = adapterFor({
      listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office)]),
      playStoredAudio: answers({ [HALL]: [NO], [OFFICE]: [NO] }),
    });
    // The speakers were claimed for a bell starting at once; two seconds of
    // waiting and a second round of refusals later, the stream only begins.
    let streamStartedAt = 0;
    let claimedUntil = 0;
    streamMock.mockImplementation(async (ids) => {
      streamStartedAt = Date.now();
      claimedUntil = getSystemState().speakerBusyUntil ?? 0;
      return heardEverywhere(ids, 314);
    });
    await throughTheRetryWait(() => executeClaimedRun(adapter, bellRun()), true);

    expect(streamStartedAt).toBeGreaterThan(0);
    expect(claimedUntil).toBeGreaterThanOrEqual(streamStartedAt + 8_000 + TALKBACK_RECOVERY_MS);
  });

  it("an unclear answer: DELIVERY_UNCERTAIN, that speaker never asked again, nothing streamed, speakers stay claimed", async () => {
    const adapter = adapterFor({
      listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office)]),
      // Protect gave the speaker its five seconds and gave up: it may be ringing.
      playStoredAudio: answers({ [HALL]: [YES], [OFFICE]: [{ status: 500, ms: 5_210 }] }),
    });
    const before = Date.now();
    const id = bellRun();
    const outcome = await executeClaimedRun(adapter, id);

    expect(outcome.status).toBe("DELIVERY_UNCERTAIN");
    expect(asked(adapter).sort()).toEqual([HALL, OFFICE]);
    expect(streamMock).not.toHaveBeenCalled();
    expect(runRow(id).resultMessage).toBe(
      "no clear answer from Office (HTTP 500 after 5.2s) — it may or may not have rung there, so it was not repeated" +
        " — played from the speakers' own storage, 1 of 2 speakers accepted",
    );
    // Hall is ringing: an uncertain result must not free the speakers under it.
    expect(getSystemState().speakerBusyUntil ?? 0).toBeGreaterThanOrEqual(before + 8_000);
  });

  it("no clear answer from anyone: still never streamed on top", async () => {
    const adapter = adapterFor({
      listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office)]),
      playStoredAudio: answers({ [HALL]: [netError("ECONNRESET")], [OFFICE]: [netError("ECONNRESET")] }),
    });
    const outcome = await executeClaimedRun(adapter, bellRun());
    expect(outcome.status).toBe("DELIVERY_UNCERTAIN");
    expect(asked(adapter)).toHaveLength(2);
    expect(streamMock).not.toHaveBeenCalled();
  });

  it("a speaker Protect has as disconnected is not asked, and is named as missed", async () => {
    const adapter = adapterFor({
      listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office, { state: "DISCONNECTED" })]),
    });
    const id = bellRun();
    const outcome = await executeClaimedRun(adapter, id);

    expect(outcome.status).toBe("PARTIAL");
    expect(asked(adapter)).toEqual([HALL]);
    expect(runRow(id).resultMessage).toBe(
      "1 of 2 speakers missed it: Office (Protect reports it disconnected)" +
        " — played from the speakers' own storage, 1 of 2 speakers accepted",
    );
  });

  describe("is streamed, saying why, when a check does not pass", () => {
    it("a speaker's own list lacks the sound — Protect would answer ok and play nothing", async () => {
      const adapter = adapterFor({
        listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office, { audioList: [SOMEONE_ELSES] })]),
      });
      const id = bellRun();
      const outcome = await executeClaimedRun(adapter, id);

      expect(outcome.status).toBe("SUCCESS");
      expect(adapter.playStoredAudio).not.toHaveBeenCalled();
      expect(streamMock).toHaveBeenCalledTimes(1);
      expect(runRow(id).resultMessage).toBe(`${STREAMED} — stored playback not used: Office does not hold the stored copy`);
    });

    it("Protect has been updated since stored playback was last heard", async () => {
      protectIs("7.5.2");
      const adapter = adapterFor({ listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office)]) });
      const id = bellRun();
      await executeClaimedRun(adapter, id);

      expect(adapter.playStoredAudio).not.toHaveBeenCalled();
      expect(adapter.listPrivateSpeakers).not.toHaveBeenCalled();
      expect(runRow(id).resultMessage).toBe(
        `${STREAMED} — stored playback not used: Protect is now 7.5.2; it was tested on 7.4.114`,
      );
    });

    it("Protect itself reports a newer version than the console has recorded yet", async () => {
      // The health poll records the version every half minute; a bell in
      // between must not be the first thing to try a new Protect.
      const adapter = adapterFor({
        metaInfo: versionIs("7.5.2"),
        listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office)]),
      });
      const id = bellRun();
      await executeClaimedRun(adapter, id);

      expect(adapter.playStoredAudio).not.toHaveBeenCalled();
      expect(streamMock).toHaveBeenCalledTimes(1);
      expect(runRow(id).resultMessage).toBe(
        `${STREAMED} — stored playback not used: Protect is now 7.5.2; it was tested on 7.4.114`,
      );
    });

    it("Protect's version cannot be read", async () => {
      const adapter = adapterFor({
        metaInfo: vi.fn().mockRejectedValue(new Error("GET /v1/meta/info -> HTTP 500")),
        listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office)]),
      });
      const id = bellRun();
      const outcome = await executeClaimedRun(adapter, id);

      expect(outcome.status).toBe("SUCCESS");
      expect(adapter.playStoredAudio).not.toHaveBeenCalled();
      expect(runRow(id).resultMessage).toContain("stored playback not used: could not read Protect's version");
    });

    it("Protect does not answer in time — the bell does not wait on it", async () => {
      const adapter = adapterFor({ listPrivateSpeakers: vi.fn(() => new Promise<PrivateSpeaker[]>(() => {})) });
      const id = bellRun();
      const outcome = await throughTheRetryWait(() => executeClaimedRun(adapter, id));

      expect(outcome.status).toBe("SUCCESS");
      expect(adapter.playStoredAudio).not.toHaveBeenCalled();
      expect(runRow(id).resultMessage).toBe(
        `${STREAMED} — stored playback not used: could not read the speakers' stored sounds (no answer after 4s)`,
      );
    });

    it("a speaker came back less than a minute ago — its list is right, but it is still downloading", async () => {
      const adapter = adapterFor({
        listPrivateSpeakers: vi
          .fn()
          .mockResolvedValue([
            inProtect(hall, { connectedSince: Date.now() - 3_600_000 }),
            inProtect(office, { connectedSince: Date.now() - 10_000 }),
          ]),
      });
      const id = bellRun();
      await executeClaimedRun(adapter, id);

      expect(adapter.playStoredAudio).not.toHaveBeenCalled();
      expect(runRow(id).resultMessage).toBe(
        `${STREAMED} — stored playback not used: Office reconnected less than a minute ago`,
      );
    });

    it("a speaker's firmware has been updated since", async () => {
      const adapter = adapterFor({
        listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office, { firmwareVersion: "1.0.9" })]),
      });
      const id = bellRun();
      await executeClaimedRun(adapter, id);

      expect(adapter.playStoredAudio).not.toHaveBeenCalled();
      expect(runRow(id).resultMessage).toBe(
        `${STREAMED} — stored playback not used: Office runs firmware 1.0.9; it was tested on 1.0.8`,
      );
    });

    it("the tested versions were never filled in", async () => {
      delete process.env.PROTECT_STORED_PLAYBACK_TESTED;
      const adapter = adapterFor({});
      const id = bellRun();
      await executeClaimedRun(adapter, id);
      expect(adapter.playStoredAudio).not.toHaveBeenCalled();
      expect(runRow(id).resultMessage).toContain("stored playback not used: PROTECT_STORED_PLAYBACK_TESTED is not set");
    });

    it("the bell's audio was replaced and its new copy is not on the speakers yet", async () => {
      writeFileSync(join(dir, "new-bell.mp3"), "a different bell");
      const adapter = adapterFor({ listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office)]) });
      const id = bellRun({ audioPath: join(dir, "new-bell.mp3") });
      await executeClaimedRun(adapter, id);

      expect(adapter.playStoredAudio).not.toHaveBeenCalled();
      expect(runRow(id).resultMessage).toBe(`${STREAMED} — stored playback not used: this sound has no stored copy yet`);
    });

    it("the copy was assigned under a minute ago — the speakers may still be downloading it", async () => {
      rememberCopy({ assignedAt: Date.now() - 20_000 });
      const adapter = adapterFor({ listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office)]) });
      const id = bellRun();
      await executeClaimedRun(adapter, id);
      expect(adapter.playStoredAudio).not.toHaveBeenCalled();
      expect(runRow(id).resultMessage).toContain("stored playback not used: the stored copy was assigned less than a minute ago");
    });

    it("the speakers' lists cannot be read", async () => {
      const adapter = adapterFor({ listPrivateSpeakers: vi.fn().mockRejectedValue(netError("ECONNRESET")) });
      const id = bellRun();
      const outcome = await executeClaimedRun(adapter, id);
      expect(outcome.status).toBe("SUCCESS");
      expect(adapter.playStoredAudio).not.toHaveBeenCalled();
      expect(runRow(id).resultMessage).toContain("stored playback not used: could not read the speakers' stored sounds");
    });
  });

  describe("is left alone — streamed with nothing added — for everything that is not an ordinary bell", () => {
    const ready = () =>
      adapterFor({ listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office)]) });

    it.each(["EMERGENCY", "DRILL"] as const)("%s runs, even of the bell's own sound", async (source) => {
      const adapter = ready();
      const id = bellRun({ source });
      await executeClaimedRun(adapter, id);
      expect(adapter.listPrivateSpeakers).not.toHaveBeenCalled();
      expect(adapter.playStoredAudio).not.toHaveBeenCalled();
      expect(runRow(id).resultMessage).toBe(STREAMED);
    });

    it("a manual play of a recording that is not a bell", async () => {
      const adapter = ready();
      const id = bellRun({ source: "MANUAL", audioPath: chime.path });
      await executeClaimedRun(adapter, id);
      expect(adapter.playStoredAudio).not.toHaveBeenCalled();
      expect(runRow(id).resultMessage).toBe(STREAMED);
    });

    it("several recordings spliced into one stream", async () => {
      const adapter = ready();
      const id = bellRun({ audioPaths: JSON.stringify([chime.path, bell.path]) });
      await executeClaimedRun(adapter, id);
      expect(adapter.playStoredAudio).not.toHaveBeenCalled();
      expect(runRow(id).resultMessage).toBe(STREAMED);
    });
  });
});

describe("playing a past run again from Activity", () => {
  const again = (id: number) =>
    ({ source: "MANUAL", requestedBy: someone, copyOf: runRow(id), localDate: "2027-01-01", localTime: "08:05" }) as const;

  it("a bell carries its recording with it, and rings from the stored copy", async () => {
    const adapter = adapterFor({ listPrivateSpeakers: vi.fn().mockResolvedValue([inProtect(hall), inProtect(office)]) });
    const first = bellRun();
    await executeClaimedRun(adapter, first);
    updateSystemState({ speakerBusyUntil: null }); // the first bell has long finished

    const { runId, outcome } = await triggerManualRun(adapter, again(first));
    expect(outcome.status).toBe("SUCCESS");
    expect(runRow(runId)).toMatchObject({
      audioPath: bell.path,
      estimatedDurationMs: 8_000,
      resultMessage: "played from the speakers' own storage — all 2 speakers accepted",
    });
    expect(asked(adapter)).toHaveLength(4);
  });

  it("a spliced announcement carries every part with it", async () => {
    const adapter = adapterFor({});
    const parts = JSON.stringify([chime.path, bell.path]);
    const first = bellRun({ source: "MANUAL", audioPath: null, audioPaths: parts, cueName: "Assembly" });
    await executeClaimedRun(adapter, first);
    updateSystemState({ speakerBusyUntil: null });

    const { runId, outcome } = await triggerManualRun(adapter, again(first));
    expect(outcome.status).toBe("SUCCESS");
    expect(runRow(runId).audioPaths).toBe(parts);
    expect(streamMock.mock.calls[1][1]).toMatchObject({ files: [chime.path, bell.path] });
  });
});

describe("reading the answer to a play command", () => {
  it("only a prompt failure from Protect itself counts as a refusal", () => {
    expect(classifyAnswer(200, 240)).toBe("accepted");
    expect(classifyAnswer(200, 5_200)).toBe("accepted");
    // What a refusing speaker looks like: measured 41–296 ms.
    expect(classifyAnswer(500, 60)).toBe("refused");
    expect(classifyAnswer(400, 30)).toBe("refused");
    expect(classifyAnswer(404, 12)).toBe("refused");
    // Protect waited out the speaker: it may have started.
    expect(classifyAnswer(500, 5_010)).toBe("uncertain");
    // The gateway in front of Protect cannot say what Protect did.
    expect(classifyAnswer(502, 15)).toBe("uncertain");
    expect(classifyAnswer(503, 15)).toBe("uncertain");
    expect(classifyAnswer(504, 30_000)).toBe("uncertain");
  });
});

describe("the one second try", () => {
  const both = () => vi.fn().mockResolvedValue([inProtect(hall), inProtect(office)]);

  it("a request that never left the console counts as a refusal and is tried again", async () => {
    const adapter = adapterFor({
      listPrivateSpeakers: both(),
      playStoredAudio: answers({ [HALL]: [YES], [OFFICE]: [netError("ECONNREFUSED"), YES] }),
    });
    const plays = await playStored(adapter, RING, [HALL, OFFICE], 0);
    expect(plays.map((p) => [p.speakerId, p.answer, p.tries])).toEqual([
      [HALL, "accepted", 1],
      [OFFICE, "accepted", 2],
    ]);
  });

  it("a timeout or a dropped connection is never tried again", async () => {
    // What the client's own twelve-second limit throws.
    const timedOut = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    const adapter = adapterFor({
      listPrivateSpeakers: both(),
      playStoredAudio: answers({ [HALL]: [timedOut], [OFFICE]: [netError("ECONNRESET")] }),
    });
    const plays = await playStored(adapter, RING, [HALL, OFFICE], 0);
    expect(plays.map((p) => [p.answer, p.tries])).toEqual([
      ["uncertain", 1],
      ["uncertain", 1],
    ]);
    expect(plays[0].detail).toBe("no answer after 12s");
    expect(asked(adapter)).toHaveLength(2);
    // Nothing to retry, so nothing is even re-read.
    expect(adapter.listPrivateSpeakers).not.toHaveBeenCalled();
  });

  it("is not made for anyone once any answer is unclear", async () => {
    const adapter = adapterFor({
      listPrivateSpeakers: both(),
      playStoredAudio: answers({ [HALL]: [netError("ECONNRESET")], [OFFICE]: [NO, YES] }),
    });
    const plays = await playStored(adapter, RING, [HALL, OFFICE], 0);
    // Office definitely refused, but with Hall in doubt nothing is repeated.
    expect(asked(adapter)).toHaveLength(2);
    expect(adapter.listPrivateSpeakers).not.toHaveBeenCalled();
    expect(plays.map((p) => [p.answer, p.tries])).toEqual([
      ["uncertain", 1],
      ["refused", 1],
    ]);
    expect(summarizeStored(plays, [])).toMatchObject({ status: "DELIVERY_UNCERTAIN", sounding: true });
  });

  it("is not made when a first answer took seconds — it would ring one room long after the rest", async () => {
    const adapter = adapterFor({
      listPrivateSpeakers: both(),
      // Hall said yes, but only after five seconds (held behind an earlier stream).
      playStoredAudio: answers({ [HALL]: [{ status: 200, ms: 5_200 }], [OFFICE]: [NO, YES] }),
    });
    const plays = await playStored(adapter, RING, [HALL, OFFICE], 0);
    expect(asked(adapter)).toHaveLength(2);
    expect(summarizeStored(plays, [])).toMatchObject({
      status: "PARTIAL",
      message:
        "1 of 2 speakers missed it: Office (refused its stored copy: HTTP 500)" +
        " — played from the speakers' own storage, 1 of 2 speakers accepted — Hall took 5.2s to answer",
    });
  });

  it("reports how late the second answer really was, its own slowness included", async () => {
    const adapter = adapterFor({
      listPrivateSpeakers: both(),
      playStoredAudio: answers({ [HALL]: [YES], [OFFICE]: [NO, { status: 200, ms: 2_600 }] }),
    });
    const plays = await playStored(adapter, RING, [HALL, OFFICE], 0);
    expect(plays[1]).toMatchObject({ answer: "accepted", tries: 2 });
    expect(plays[1].lateMs ?? 0).toBeGreaterThanOrEqual(2_600);
  });

  it("is not made for a speaker that has dropped off, or lost the sound, since it refused", async () => {
    const adapter = adapterFor({
      listPrivateSpeakers: vi
        .fn()
        .mockResolvedValue([inProtect(hall, { state: "DISCONNECTED" }), inProtect(office, { audioList: [] })]),
      playStoredAudio: answers({ [HALL]: [NO], [OFFICE]: [NO] }),
    });
    const plays = await playStored(adapter, RING, [HALL, OFFICE], 0);
    expect(asked(adapter)).toHaveLength(2);
    expect(plays.every((p) => p.answer === "refused" && p.tries === 1)).toBe(true);
    // Nobody rang and nobody may have: the stream is safe.
    expect(summarizeStored(plays, [])).toMatchObject({
      status: "FALLBACK",
      sounding: false,
      message: "every speaker refused its stored copy (HTTP 500)",
    });
  });

  it("is not made when the speakers cannot be re-read", async () => {
    const adapter = adapterFor({
      listPrivateSpeakers: vi.fn().mockRejectedValue(netError("ECONNRESET")),
      playStoredAudio: answers({ [HALL]: [YES], [OFFICE]: [NO] }),
    });
    const plays = await playStored(adapter, RING, [HALL, OFFICE], 0);
    expect(asked(adapter)).toHaveLength(2);
    expect(summarizeStored(plays, []).status).toBe("PARTIAL");
  });

  it("a second answer that is unclear ends there: uncertain, not a third try", async () => {
    const adapter = adapterFor({
      listPrivateSpeakers: both(),
      playStoredAudio: answers({ [HALL]: [YES], [OFFICE]: [NO, { status: 500, ms: 5_100 }] }),
    });
    const plays = await playStored(adapter, RING, [HALL, OFFICE], 0);
    expect(asked(adapter)).toHaveLength(3);
    const summary = summarizeStored(plays, []);
    expect(summary.status).toBe("DELIVERY_UNCERTAIN");
    expect(summary.sounding).toBe(true);
  });
});

describe("the Activity line", () => {
  it("names a speaker that said yes but took seconds to say it", () => {
    const summary = summarizeStored(
      [
        { speakerId: HALL, answer: "accepted", tries: 1, detail: "HTTP 200", answerMs: 230 },
        { speakerId: OFFICE, answer: "accepted", tries: 1, detail: "HTTP 200 after 5.2s", answerMs: 5_210 },
      ],
      [],
    );
    expect(summary).toMatchObject({
      status: "SUCCESS",
      message: "played from the speakers' own storage — all 2 speakers accepted — Office took 5.2s to answer",
    });
  });

  it("keeps refusals and unclear answers apart in one line", () => {
    const summary = summarizeStored(
      [
        { speakerId: HALL, answer: "uncertain", tries: 1, detail: "HTTP 500 after 5.0s" },
        { speakerId: OFFICE, answer: "refused", tries: 2, detail: "HTTP 500" },
      ],
      [],
    );
    expect(summary.status).toBe("DELIVERY_UNCERTAIN");
    expect(summary.message).toBe(
      "no clear answer from Hall (HTTP 500 after 5.0s) — it may or may not have rung there, so it was not repeated" +
        " — played from the speakers' own storage, 0 of 2 speakers accepted" +
        " — missed: Office (refused its stored copy twice: HTTP 500)",
    );
  });
});

describe("keeping the bell's copy on the speakers", () => {
  const NEW_MP3 = "22222222-aaaa-bbbb-cccc-000000000002.mp3";
  const NEW_OGG = "22222222-aaaa-bbbb-cccc-000000000002.ogg";
  const ownName = (sha: string) => `bell-console-${sha.slice(0, 20)}`;
  const encode = vi.fn(async () => Buffer.from("encoded mp3"));

  /** A scheduled bell that plays this recording. */
  function scheduleBell(file: { path: string }, name: string, over: Partial<typeof schema.soundCues.$inferInsert> = {}): number {
    const now = Date.now();
    const audioFileId = db
      .insert(schema.audioFiles)
      .values({ name, storedName: file.path, sizeBytes: 1, createdAt: now })
      .onConflictDoUpdate({ target: schema.audioFiles.storedName, set: { name } })
      .returning({ id: schema.audioFiles.id })
      .get().id;
    const cueId = db
      .insert(schema.soundCues)
      .values({ name, deliveryMethod: "PROTECT_TALKBACK_AUDIO", audioFileId, createdAt: now, updatedAt: now, ...over })
      .returning({ id: schema.soundCues.id })
      .get().id;
    seedEvent(seedPlan(`${name} plan`), "08:55", cueId);
    return cueId;
  }

  /** A Protect that holds files and speaker lists, and changes them when told to. */
  function protect(files: RingtoneFile[], lists: Record<string, string[]>) {
    const state = { files: [...files], lists: { ...lists } };
    const adapter = adapterFor({
      listRingtones: vi.fn(async () => [...state.files]),
      listPrivateSpeakers: vi.fn(async () =>
        Object.entries(state.lists).map(([id, audioList]) => ({ id, mac: id.replace("spk-", ""), state: "CONNECTED", audioList })),
      ),
      uploadRingtone: vi.fn(async (_mp3: Buffer, fileName: string) => {
        const originalName = fileName.replace(/\.mp3$/, "");
        const made = [
          { id: NEW_OGG, originalName },
          { id: NEW_MP3, originalName },
        ];
        state.files.push(...made);
        return made;
      }),
      setSpeakerAudioList: vi.fn(async (id: string, list: string[]) => (state.lists[id] = list)),
      deleteRingtone: vi.fn(async (id: string) => {
        state.files = state.files.filter((f) => f.id !== id);
      }),
    });
    return { adapter, state };
  }

  beforeEach(() => {
    db.delete(schema.bellEvents).run();
    db.delete(schema.bellPlans).run();
    db.delete(schema.soundCues).run();
    db.delete(schema.audioFiles).run();
    db.delete(schema.settings).run();
    encode.mockClear();
  });

  it("does nothing at all while the switch is off", async () => {
    delete process.env.PROTECT_STORED_PLAYBACK;
    scheduleBell(bell, "School Bell");
    const { adapter } = protect([], { [HALL]: [], [OFFICE]: [] });
    const report = await syncStoredCopies(adapter, encode);

    expect(report).toMatchObject({ ran: false, uploaded: 0, assigned: 0 });
    expect(report.reason).toBeUndefined();
    expect(adapter.listRingtones).not.toHaveBeenCalled();
    expect(adapter.uploadRingtone).not.toHaveBeenCalled();
  });

  it("does nothing, and says why, on a Protect version it was not tested on", async () => {
    protectIs("7.5.2");
    scheduleBell(bell, "School Bell");
    const { adapter } = protect([], { [HALL]: [] });
    const report = await syncStoredCopies(adapter, encode);
    expect(report).toMatchObject({ ran: false, reason: "Protect is now 7.5.2; it was tested on 7.4.114" });
    expect(adapter.uploadRingtone).not.toHaveBeenCalled();
  });

  it("uploads the bell once and adds it to every speaker's list, keeping what was already there", async () => {
    scheduleBell(bell, "School Bell");
    const { adapter, state } = protect([{ id: SOMEONE_ELSES }], { [HALL]: [SOMEONE_ELSES], [OFFICE]: [], "spk-NOT-OURS": [] });
    const report = await syncStoredCopies(adapter, encode);

    expect(report).toMatchObject({ ran: true, uploaded: 1, removed: 0, assigned: 2, errors: [] });
    expect(encode).toHaveBeenCalledWith(bell.path);
    expect(vi.mocked(adapter.uploadRingtone).mock.calls[0][1]).toBe(`${ownName(bell.sha256)}.mp3`);
    expect(state.lists[HALL]).toEqual([SOMEONE_ELSES, NEW_MP3]);
    expect(state.lists[OFFICE]).toEqual([NEW_MP3]);
    // A speaker the console has never been told about is not its to change.
    expect(state.lists["spk-NOT-OURS"]).toEqual([]);
    expect(readCopies()).toMatchObject([{ sha256: bell.sha256, ringtoneId: NEW_MP3, siblingIds: [NEW_OGG] }]);
    expect(adapter.deleteRingtone).not.toHaveBeenCalled();
  });

  it("a second pass finds everything in place and changes nothing", async () => {
    scheduleBell(bell, "School Bell");
    const { adapter } = protect([], { [HALL]: [], [OFFICE]: [] });
    await syncStoredCopies(adapter, encode);
    const assignedAt = readCopies()[0].assignedAt;
    vi.mocked(adapter.uploadRingtone).mockClear();
    vi.mocked(adapter.setSpeakerAudioList).mockClear();
    updateSystemState({ speakerBusyUntil: null }); // ten minutes later

    const report = await syncStoredCopies(adapter, encode);
    expect(report).toMatchObject({ ran: true, uploaded: 0, removed: 0, assigned: 0, errors: [] });
    expect(adapter.uploadRingtone).not.toHaveBeenCalled();
    expect(adapter.setSpeakerAudioList).not.toHaveBeenCalled();
    expect(adapter.deleteRingtone).not.toHaveBeenCalled();
    // The "just assigned" clock is not restarted by a pass that assigned nothing.
    expect(readCopies()[0].assignedAt).toBe(assignedAt);
  });

  it("stores only sounds that scheduled bells play — not emergency sounds, not announcements", async () => {
    scheduleBell(bell, "School Bell");
    scheduleBell(soundFile("lockdown.mp3", "lockdown alarm"), "Lockdown", { isEmergency: true });
    // A recording no bell event uses.
    const now = Date.now();
    db.insert(schema.audioFiles).values({ name: "Chime", storedName: chime.path, sizeBytes: 1, createdAt: now }).run();
    const { adapter } = protect([], { [HALL]: [] });
    const report = await syncStoredCopies(adapter, encode);

    expect(report.uploaded).toBe(1);
    expect(encode).toHaveBeenCalledTimes(1);
    expect(encode).toHaveBeenCalledWith(bell.path);
  });

  it("replaces the copy when the bell's audio is replaced, and takes the old one off the speakers", async () => {
    const newBell = soundFile("replacement-bell.mp3", "a replacement bell");
    scheduleBell(newBell, "School Bell");
    rememberCopy(); // the old bell: RING + TWIN, no longer used by any bell
    const { adapter, state } = protect(
      [{ id: RING, originalName: ownName(bell.sha256) }, { id: TWIN, originalName: ownName(bell.sha256) }, { id: SOMEONE_ELSES }],
      { [HALL]: [SOMEONE_ELSES, RING], [OFFICE]: [RING] },
    );
    const report = await syncStoredCopies(adapter, encode);

    expect(report).toMatchObject({ ran: true, uploaded: 1, removed: 2, assigned: 2, errors: [] });
    expect(state.lists[HALL]).toEqual([SOMEONE_ELSES, NEW_MP3]);
    expect(state.lists[OFFICE]).toEqual([NEW_MP3]);
    expect(vi.mocked(adapter.deleteRingtone).mock.calls.map((c) => c[0]).sort()).toEqual([RING, TWIN].sort());
    expect(state.files.map((f) => f.id).sort()).toEqual([NEW_MP3, NEW_OGG, SOMEONE_ELSES].sort());
    expect(readCopies().map((c) => c.sha256)).toEqual([newBell.sha256]);
  });

  it("recognises its own earlier upload by name instead of uploading again (a restored database)", async () => {
    scheduleBell(bell, "School Bell");
    const { adapter, state } = protect(
      [{ id: RING, originalName: ownName(bell.sha256) }, { id: TWIN, originalName: ownName(bell.sha256) }],
      { [HALL]: [RING], [OFFICE]: [RING] },
    );
    const report = await syncStoredCopies(adapter, encode);

    expect(report).toMatchObject({ ran: true, uploaded: 0, removed: 0, assigned: 0 });
    expect(adapter.uploadRingtone).not.toHaveBeenCalled();
    expect(readCopies()).toMatchObject([{ sha256: bell.sha256, ringtoneId: RING, siblingIds: [TWIN] }]);
    expect(state.files).toHaveLength(2);
  });

  it("uploads again when someone has removed the copy in Protect", async () => {
    scheduleBell(bell, "School Bell");
    rememberCopy();
    const { adapter, state } = protect([], { [HALL]: [], [OFFICE]: [] });
    const report = await syncStoredCopies(adapter, encode);
    expect(report).toMatchObject({ uploaded: 1, assigned: 2 });
    expect(state.lists[HALL]).toEqual([NEW_MP3]);
    expect(readCopies()[0].ringtoneId).toBe(NEW_MP3);
  });

  it("takes nothing away on a pass that could not read a bell's recording", async () => {
    // The recording is briefly unreadable (a restore in progress, say): its
    // copy must not be mistaken for one that no bell uses any more.
    scheduleBell({ path: join(dir, "not-there-right-now.mp3") }, "School Bell");
    rememberCopy();
    const { adapter, state } = protect(
      [{ id: RING, originalName: ownName(bell.sha256) }, { id: TWIN, originalName: ownName(bell.sha256) }],
      { [HALL]: [RING], [OFFICE]: [RING] },
    );
    const report = await syncStoredCopies(adapter, encode);

    expect(report.errors).toEqual(["could not read not-there-right-now.mp3"]);
    expect(adapter.deleteRingtone).not.toHaveBeenCalled();
    expect(adapter.setSpeakerAudioList).not.toHaveBeenCalled();
    expect(state.lists[HALL]).toEqual([RING]);
    expect(readCopies().map((c) => c.ringtoneId)).toEqual([RING]);
  });

  it("claims the speakers while it changes their lists, and not when there is nothing to change", async () => {
    scheduleBell(bell, "School Bell");
    const { adapter } = protect([], { [HALL]: [], [OFFICE]: [] });
    const before = Date.now();
    await syncStoredCopies(adapter, encode);
    // The speakers are downloading: nothing should start playing into that.
    expect(getSystemState().speakerBusyUntil ?? 0).toBeGreaterThan(before + 3_000);

    updateSystemState({ speakerBusyUntil: null });
    await syncStoredCopies(adapter, encode);
    expect(getSystemState().speakerBusyUntil).toBeNull();
  });

  it("a button pressed while the lists are being changed waits its turn — it is not refused as busy", async () => {
    scheduleBell(bell, "School Bell");
    const { adapter } = protect([], { [HALL]: [], [OFFICE]: [] });
    await syncStoredCopies(adapter, encode);
    expect(getSystemState().speakerBusyUntil ?? 0).toBeGreaterThan(Date.now());

    // A manual play gives up after four seconds of waiting for the speakers.
    const id = bellRun({ source: "MANUAL", audioPath: chime.path, cueName: "Chime" });
    const outcome = await throughTheRetryWait(() => executeClaimedRun(adapter, id), true);
    expect(outcome.status).toBe("SUCCESS");
    expect(runRow(id).resultMessage).toBe(STREAMED);
  });

  it("leaves the speakers alone when something starts while it is still uploading", async () => {
    scheduleBell(bell, "School Bell");
    const { adapter, state } = protect([], { [HALL]: [SOMEONE_ELSES], [OFFICE]: [] });
    // Someone presses a button while the bell is being encoded.
    const duringEncode = vi.fn(async () => {
      updateSystemState({ speakerBusyUntil: Date.now() + 9_000 });
      return Buffer.from("encoded mp3");
    });
    const first = await syncStoredCopies(adapter, duringEncode);

    expect(first).toMatchObject({ ran: true, busy: true, uploaded: 1, assigned: 0, reason: "the speakers are in use" });
    expect(adapter.setSpeakerAudioList).not.toHaveBeenCalled();
    expect(state.lists[HALL]).toEqual([SOMEONE_ELSES]);

    // The next pass finishes the job without uploading the bell a second time.
    updateSystemState({ speakerBusyUntil: null });
    const second = await syncStoredCopies(adapter, duringEncode);
    expect(second).toMatchObject({ ran: true, uploaded: 0, assigned: 2 });
    expect(adapter.uploadRingtone).toHaveBeenCalledTimes(1);
    expect(state.lists[OFFICE]).toEqual([NEW_MP3]);
  });

  it("starts the one-minute wait when a speaker is told to download, not when the pass began", async () => {
    scheduleBell(bell, "School Bell");
    const { adapter } = protect([], { [HALL]: [] });
    let encodedAt = 0;
    const slowEncode = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 60));
      encodedAt = Date.now();
      return Buffer.from("encoded mp3");
    });
    await syncStoredCopies(adapter, slowEncode);
    expect(encodedAt).toBeGreaterThan(0);
    expect(readCopies()[0].assignedAt).toBeGreaterThanOrEqual(encodedAt);
  });

  it("leaves alone a file that carries its naming but is not on its own record — it may be another console's", async () => {
    scheduleBell(bell, "School Bell");
    const theirs = "99999999-aaaa-bbbb-cccc-000000000009.mp3";
    const { adapter, state } = protect([{ id: theirs, originalName: ownName("f".repeat(64)) }], { [HALL]: [theirs] });
    await syncStoredCopies(adapter, encode);

    expect(adapter.deleteRingtone).not.toHaveBeenCalled();
    expect(state.lists[HALL]).toEqual([theirs, NEW_MP3]);
  });

  it("keeps an old copy on record when Protect will not delete it, and tries again next pass", async () => {
    const newBell = soundFile("second-replacement.mp3", "yet another bell");
    scheduleBell(newBell, "School Bell");
    rememberCopy();
    const { adapter, state } = protect(
      [{ id: RING, originalName: ownName(bell.sha256) }, { id: TWIN, originalName: ownName(bell.sha256) }],
      { [HALL]: [RING] },
    );
    vi.mocked(adapter.deleteRingtone).mockRejectedValueOnce(new Error("DELETE -> HTTP 500"));
    const first = await syncStoredCopies(adapter, encode);
    expect(first.errors.some((e) => e.startsWith("could not remove"))).toBe(true);
    expect(readCopies().map((c) => c.sha256).sort()).toEqual([bell.sha256, newBell.sha256].sort());

    updateSystemState({ speakerBusyUntil: null });
    await syncStoredCopies(adapter, encode);
    expect(state.files.map((f) => f.id).sort()).toEqual([NEW_MP3, NEW_OGG].sort());
    expect(readCopies().map((c) => c.sha256)).toEqual([newBell.sha256]);
  });

  it("never deletes a file it did not upload", async () => {
    scheduleBell(bell, "School Bell");
    const { adapter } = protect(
      [{ id: SOMEONE_ELSES, originalName: "Morning chime" }, { id: "zz-test.mp3", originalName: "zz-school-bell" }],
      { [HALL]: [SOMEONE_ELSES, "zz-test.mp3"] },
    );
    await syncStoredCopies(adapter, encode);
    expect(adapter.deleteRingtone).not.toHaveBeenCalled();
  });

  it("steps aside while the speakers are in use, and asks to be run again soon", async () => {
    scheduleBell(bell, "School Bell");
    const { adapter } = protect([], { [HALL]: [] });

    updateSystemState({ speakerBusyUntil: Date.now() + 5_000 });
    expect(await syncStoredCopies(adapter, encode)).toMatchObject({ ran: false, busy: true, reason: "the speakers are in use" });

    updateSystemState({ speakerBusyUntil: null });
    insertClaimedRun({ status: "PENDING", source: "SCHEDULE", scheduledAtUtc: Date.now() + 45_000 });
    expect(await syncStoredCopies(adapter, encode)).toMatchObject({ ran: false, busy: true, reason: "a bell is due" });

    expect(adapter.listRingtones).not.toHaveBeenCalled();
    expect(adapter.setSpeakerAudioList).not.toHaveBeenCalled();
  });

  it("reports an upload Protect refused, and leaves the speakers' lists alone", async () => {
    scheduleBell(bell, "School Bell");
    const { adapter } = protect([], { [HALL]: [SOMEONE_ELSES] });
    vi.mocked(adapter.uploadRingtone).mockRejectedValue(new Error("POST /files/ringtones -> HTTP 400 too many files"));
    const report = await syncStoredCopies(adapter, encode);

    expect(report.ran).toBe(true);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toContain("could not store school-bell.mp3");
    expect(adapter.setSpeakerAudioList).not.toHaveBeenCalled();
    expect(readCopies()).toEqual([]);
  });

  describe("works only inside its own claim on the speakers", () => {
    /** The bell's audio was replaced: two lists to change, then two old files to delete. */
    function replacedBell(name: string) {
      const newBell = soundFile(name, `a replacement called ${name}`);
      const cueId = scheduleBell(newBell, "School Bell");
      rememberCopy(); // the old bell: RING + TWIN, no longer used by any bell
      const made = protect(
        [{ id: RING, originalName: ownName(bell.sha256) }, { id: TWIN, originalName: ownName(bell.sha256) }],
        { [HALL]: [RING], [OFFICE]: [RING] },
      );
      return { ...made, newBell, cueId };
    }

    it("gives every change only the time that is left of its claim", async () => {
      const { adapter } = replacedBell("timed-replacement.mp3");
      await syncStoredCopies(adapter, encode);

      const limits = [
        ...vi.mocked(adapter.setSpeakerAudioList).mock.calls.map((c) => c[2]),
        ...vi.mocked(adapter.deleteRingtone).mock.calls.map((c) => c[1]),
      ];
      expect(limits).toHaveLength(4);
      for (const ms of limits) {
        expect(ms).toBeGreaterThan(0);
        // Changes are sent in the first second and a half; the rest of the
        // claim is for Protect and the speakers to finish in.
        expect(ms).toBeLessThanOrEqual(1_500);
      }
    });

    it("stops when its time with the speakers runs out, and finishes the job on the next pass", async () => {
      scheduleBell(bell, "School Bell");
      const { adapter, state } = protect([], { [HALL]: [], [OFFICE]: [] });
      // Protect is slow today: each list change takes 1.2 seconds.
      vi.mocked(adapter.setSpeakerAudioList).mockImplementation(async (id, list) => {
        await new Promise((r) => setTimeout(r, 1_200));
        return (state.lists[id] = list);
      });
      const claimed = Date.now();
      const first = await throughTheRetryWait(() => syncStoredCopies(adapter, encode), true);

      expect(first).toMatchObject({ ran: true, busy: true, assigned: 1, reason: "its time with the speakers ran out" });
      expect(adapter.setSpeakerAudioList).toHaveBeenCalledTimes(1);
      expect(state.lists).toEqual({ [HALL]: [NEW_MP3], [OFFICE]: [] });
      // It did not take the speakers for any longer to get the job done.
      expect(getSystemState().speakerBusyUntil ?? 0).toBeLessThanOrEqual(claimed + 3_600);

      updateSystemState({ speakerBusyUntil: null }); // a minute later
      const second = await throughTheRetryWait(() => syncStoredCopies(adapter, encode), true);
      expect(second).toMatchObject({ ran: true, uploaded: 0, assigned: 1, errors: [] });
      expect(second.busy).toBeUndefined();
      expect(state.lists).toEqual({ [HALL]: [NEW_MP3], [OFFICE]: [NEW_MP3] });
      expect(adapter.uploadRingtone).toHaveBeenCalledTimes(1);
    });

    const takeovers: [string, (cueId: number) => void][] = [
      ["an emergency alert has started", (cueId) => updateSystemState({ alertCueId: cueId })],
      ["the speakers have passed to something else", () => updateSystemState({ speakerBusyUntil: Date.now() + 9_000 })],
    ];
    it.each(takeovers)("makes no further change once %s", async (_what, takeOver) => {
      const { adapter, state, newBell, cueId } = replacedBell("interrupted-replacement.mp3");
      // It happens while the first speaker's list is being changed.
      vi.mocked(adapter.setSpeakerAudioList).mockImplementationOnce(async (id, list) => {
        takeOver(cueId);
        return (state.lists[id] = list);
      });
      const first = await syncStoredCopies(adapter, encode);

      expect(first).toMatchObject({ ran: true, busy: true, assigned: 1, removed: 0, reason: "the speakers are in use" });
      expect(adapter.setSpeakerAudioList).toHaveBeenCalledTimes(1);
      expect(adapter.deleteRingtone).not.toHaveBeenCalled();
      expect(state.lists[OFFICE]).toEqual([RING]);
      // The old copy stays on record, so the files left in Protect are not forgotten.
      expect(readCopies().map((c) => c.sha256)).toEqual([newBell.sha256, bell.sha256]);

      updateSystemState({ speakerBusyUntil: null, alertCueId: null });
      const second = await syncStoredCopies(adapter, encode);
      expect(second).toMatchObject({ ran: true, uploaded: 0, assigned: 1, removed: 2, errors: [] });
      expect(state.lists).toEqual({ [HALL]: [NEW_MP3], [OFFICE]: [NEW_MP3] });
      expect(state.files.map((f) => f.id).sort()).toEqual([NEW_MP3, NEW_OGG].sort());
      expect(readCopies().map((c) => c.sha256)).toEqual([newBell.sha256]);
    });

    it("a list change that was cut off still starts the one-minute wait — Protect may have made it all the same", async () => {
      scheduleBell(bell, "School Bell");
      const { adapter, state } = protect([], { [HALL]: [] });
      vi.mocked(adapter.setSpeakerAudioList).mockImplementationOnce(async (id, list) => {
        state.lists[id] = list;
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      });
      const before = Date.now();
      const report = await syncStoredCopies(adapter, encode);

      expect(report.assigned).toBe(0);
      expect(report.errors).toEqual([`could not update ${HALL}: The operation was aborted due to timeout`]);
      expect(readCopies()[0].assignedAt).toBeGreaterThanOrEqual(before);
    });

    it("a list change that never left the console starts no wait", async () => {
      scheduleBell(bell, "School Bell");
      const { adapter } = protect([], { [HALL]: [] });
      vi.mocked(adapter.setSpeakerAudioList).mockRejectedValueOnce(netError("ECONNREFUSED"));
      await syncStoredCopies(adapter, encode);
      expect(readCopies()[0].assignedAt).toBe(0);
    });
  });

  describe("forgets none of its own files in Protect", () => {
    it("an old copy whose twin would not delete is cleared away on a later pass, though its MP3 is gone", async () => {
      const newBell = soundFile("third-replacement.mp3", "one more bell");
      scheduleBell(newBell, "School Bell");
      rememberCopy();
      const { adapter, state } = protect(
        [{ id: RING, originalName: ownName(bell.sha256) }, { id: TWIN, originalName: ownName(bell.sha256) }],
        { [HALL]: [RING] },
      );
      // The MP3 goes; its twin will not, this time.
      vi.mocked(adapter.deleteRingtone).mockImplementationOnce(async (id) => {
        state.files = state.files.filter((f) => f.id !== id);
      });
      vi.mocked(adapter.deleteRingtone).mockRejectedValueOnce(new Error("DELETE -> HTTP 500"));
      const first = await syncStoredCopies(adapter, encode);

      expect(first).toMatchObject({ removed: 1, errors: [`could not remove ${TWIN}: DELETE -> HTTP 500`] });
      expect(state.files.map((f) => f.id).sort()).toEqual([NEW_MP3, NEW_OGG, TWIN].sort());
      expect(readCopies().map((c) => c.sha256)).toEqual([newBell.sha256, bell.sha256]);

      // Ten minutes later only the twin is left of the old copy. It is still the console's to remove.
      updateSystemState({ speakerBusyUntil: null });
      const second = await syncStoredCopies(adapter, encode);
      expect(second).toMatchObject({ uploaded: 0, removed: 1, errors: [] });
      expect(vi.mocked(adapter.deleteRingtone).mock.calls.map((c) => c[0])).toEqual([RING, TWIN, TWIN]);
      expect(state.files.map((f) => f.id).sort()).toEqual([NEW_MP3, NEW_OGG].sort());
      expect(readCopies().map((c) => c.sha256)).toEqual([newBell.sha256]);
    });

    it("uploads again when the MP3 was removed in Protect, and clears away the twin it left behind", async () => {
      scheduleBell(bell, "School Bell");
      rememberCopy();
      const { adapter, state } = protect([{ id: TWIN, originalName: ownName(bell.sha256) }], { [HALL]: [], [OFFICE]: [] });
      const report = await syncStoredCopies(adapter, encode);

      expect(report).toMatchObject({ ran: true, uploaded: 1, assigned: 2, removed: 1, errors: [] });
      expect(vi.mocked(adapter.deleteRingtone).mock.calls.map((c) => c[0])).toEqual([TWIN]);
      expect(state.files.map((f) => f.id).sort()).toEqual([NEW_MP3, NEW_OGG].sort());
      expect(readCopies()).toMatchObject([{ sha256: bell.sha256, ringtoneId: NEW_MP3, siblingIds: [NEW_OGG] }]);
    });

    it("a bell rings from the copy that is in Protect, not from a leftover record of the same sound", async () => {
      scheduleBell(bell, "School Bell");
      rememberCopy();
      const { adapter } = protect([{ id: TWIN, originalName: ownName(bell.sha256) }], { [HALL]: [], [OFFICE]: [] });
      vi.mocked(adapter.deleteRingtone).mockRejectedValue(new Error("DELETE -> HTTP 500"));
      await syncStoredCopies(adapter, encode);
      // Two records of one sound: the copy in use first, then the leftover.
      expect(readCopies().map((c) => c.ringtoneId)).toEqual([NEW_MP3, RING]);

      // Ten minutes on, the bell rings.
      setSetting(COPIES_SETTING, readCopies().map((c) => ({ ...c, assignedAt: Date.now() - 600_000 })));
      updateSystemState({ speakerBusyUntil: null });
      const ringing = adapterFor({
        listPrivateSpeakers: vi
          .fn()
          .mockResolvedValue([inProtect(hall, { audioList: [NEW_MP3] }), inProtect(office, { audioList: [NEW_MP3] })]),
      });
      const outcome = await executeClaimedRun(ringing, bellRun());

      expect(outcome.status).toBe("SUCCESS");
      expect(vi.mocked(ringing.playStoredAudio).mock.calls.map((c) => c[1])).toEqual([NEW_MP3, NEW_MP3]);
      expect(streamMock).not.toHaveBeenCalled();
    });

    it("keeps a leftover record through a pass that had to step aside", async () => {
      scheduleBell(bell, "School Bell");
      rememberCopy();
      const { adapter, state } = protect([{ id: TWIN, originalName: ownName(bell.sha256) }], { [HALL]: [] });
      // Something starts while the bell is being encoded.
      const duringEncode = vi.fn(async () => {
        updateSystemState({ speakerBusyUntil: Date.now() + 9_000 });
        return Buffer.from("encoded mp3");
      });
      const first = await syncStoredCopies(adapter, duringEncode);
      expect(first).toMatchObject({ busy: true, uploaded: 1, removed: 0 });
      expect(readCopies().map((c) => c.ringtoneId)).toEqual([NEW_MP3, RING]);

      updateSystemState({ speakerBusyUntil: null });
      const second = await syncStoredCopies(adapter, duringEncode);
      expect(second).toMatchObject({ uploaded: 0, assigned: 1, removed: 1, errors: [] });
      expect(state.files.map((f) => f.id).sort()).toEqual([NEW_MP3, NEW_OGG].sort());
      expect(readCopies().map((c) => c.ringtoneId)).toEqual([NEW_MP3]);
    });

    it("keeps no leftover record for a twin that the copy in use counts as its own", async () => {
      // The MP3 was removed and uploaded again by another hand under the same
      // name; the twin now belongs with that one and must not be deleted.
      scheduleBell(bell, "School Bell");
      rememberCopy();
      const other = "33333333-aaaa-bbbb-cccc-000000000003.mp3";
      const { adapter, state } = protect(
        [{ id: TWIN, originalName: ownName(bell.sha256) }, { id: other, originalName: ownName(bell.sha256) }],
        { [HALL]: [other] },
      );
      const report = await syncStoredCopies(adapter, encode);

      expect(report).toMatchObject({ uploaded: 0, removed: 0, errors: [] });
      expect(adapter.deleteRingtone).not.toHaveBeenCalled();
      expect(state.files).toHaveLength(2);
      expect(readCopies()).toMatchObject([{ sha256: bell.sha256, ringtoneId: other, siblingIds: [TWIN] }]);
      expect(readCopies()).toHaveLength(1);
    });
  });
});
