/**
 * The single execution path for every kind of playback — scheduled bells,
 * manual cues, typed announcements, emergency cues. One lifecycle, one audit
 * surface, one retry policy.
 *
 * Retry policy (the no-double-bell rule): webhook POSTs are not idempotent, so
 * we retry only errors that provably occurred BEFORE the request could have
 * been transmitted. Anything ambiguous becomes DELIVERY_UNCERTAIN and is never
 * retried automatically — the UI offers a manual re-trigger instead.
 */
import { isTalkback } from "@/lib/delivery";
import { isIPv4 } from "node:net";
import { and, asc, eq, gte, inArray, isNull } from "drizzle-orm";
import { env } from "@/env";
import { db, schema } from "@/lib/db/client";
import { writeAudit } from "@/lib/audit";
import type { ProtectAdapter } from "@/lib/protect/adapter";
import { resolveTargetMacs } from "@/lib/zones";
import {
  COOLDOWN_MS,
  TALKBACK_RECOVERY_MS,
  acquireSpeaker,
  estimateDurationMs,
  forceClaimSpeaker,
  holdSpeakerFor,
  releaseSpeaker,
} from "@/lib/speaker-lock";
import { streamToSpeakers, TalkbackError, type SpeakerShortfall } from "@/lib/protect/talkback";
import { getPrivateSession } from "@/lib/protect/private";
import { coerceTone } from "@/lib/protect/tones";
import { errorDetail, isPreTransmission } from "@/lib/protect/errors";
import { planStoredPlay, playStored, summarizeStored } from "@/lib/stored-playback";
import { audioPath } from "@/lib/audio";
import { getSystemState } from "@/lib/state";
import { alertKey, beginOnce, deliveryInterrupted, emergencyPending, endOnce, incomingOnce } from "./priority";

export type RunRow = typeof schema.scheduledRuns.$inferSelect;
export type RunStatus = RunRow["status"];

export interface ExecOutcome {
  status: RunStatus;
  httpStatus?: number;
  latencyMs?: number;
  message?: string;
  /**
   * Set when delivery returned while a speaker is, or may be, still playing —
   * a stored bell is acknowledged in a fraction of a second and then sounds
   * for its full length. The speakers stay claimed whatever the status says.
   */
  stillSounding?: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** How long an emergency keeps retrying a speaker that is still sounding. */
const PREEMPT_RETRY_MS = 9000;

/**
 * Drills get longer, because a drill sound whose real length the console does
 * not know (a Protect webhook sound with no declared duration) can still be
 * playing when the closing "this is a drill" tag is due. Waiting it out is far
 * better than abandoning the drill.
 */
const DRILL_BUSY_RETRY_MS = 20_000;

/**
 * A speaker will refuse a talkback session that arrives while it is still
 * releasing the previous one, closing the socket before any audio is sent.
 * Retrying is safe because nothing was transmitted.
 */
const TALKBACK_ATTEMPTS = 3;
const TALKBACK_RETRY_MS = 2_500;

async function attemptWithRetry(
  call: () => Promise<{ status: number; ms: number; detail?: string }>,
): Promise<
  | { ok: true; status: number; ms: number; detail?: string }
  | { ok: false; uncertain: boolean; message: string }
> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await call();
      return { ok: true, status: r.status, ms: r.ms, detail: r.detail };
    } catch (err) {
      if (isPreTransmission(err) && attempt < 3) {
        await sleep(500);
        continue;
      }
      return { ok: false, uncertain: !isPreTransmission(err), message: errorDetail(err) };
    }
  }
  return { ok: false, uncertain: false, message: "unreachable" };
}

function resolveRunMacs(run: RunRow): string[] {
  if (run.targetMacs) {
    try {
      const macs = JSON.parse(run.targetMacs) as string[];
      if (Array.isArray(macs) && macs.length > 0) return macs;
    } catch {
      /* fall through */
    }
  }
  // Scheduled runs resolve their cue's zone at execution time, so speakers
  // adopted after materialization are still included.
  let zoneId: number | null | undefined;
  if (run.cueId != null) {
    const cue = db.select().from(schema.soundCues).where(eq(schema.soundCues.id, run.cueId)).get();
    zoneId = cue?.zoneId;
  }
  return resolveTargetMacs(zoneId);
}

async function prepareSpeakers(ids: string[]) {
  const { prepareOtherSpeakerUse } = await import("@/lib/protect/speaker-stream");
  await Promise.all(ids.map(id => prepareOtherSpeakerUse(id, getPrivateSession())));
}

async function performDelivery(adapter: ProtectAdapter, run: RunRow): Promise<ExecOutcome> {
  if (run.deliveryMethod === "PROTECT_WEBHOOK") {
    if (!run.webhookId) return { status: "FAILED", message: "cue has no webhook ID" };
    const r = await attemptWithRetry(() => adapter.triggerWebhook(run.webhookId!));
    if (!r.ok) {
      return { status: r.uncertain ? "DELIVERY_UNCERTAIN" : "FAILED", message: r.message };
    }
    if (r.status === 204) return { status: "SUCCESS", httpStatus: r.status, latencyMs: r.ms };
    return {
      status: "FAILED",
      httpStatus: r.status,
      latencyMs: r.ms,
      message:
        r.status === 404
          ? `HTTP 404 — no Alarm Manager automation has webhook ID "${run.webhookId}"`
          : `HTTP ${r.status}`,
    };
  }

  if (run.deliveryMethod === "PROTECT_TALKBACK_AUDIO") {
    // A composite run is several files spliced into one continuous stream —
    // one talkback session instead of several.
    let files: string[] | undefined;
    if (run.audioPaths) {
      try {
        const parsed = JSON.parse(run.audioPaths) as string[];
        if (Array.isArray(parsed) && parsed.length > 0) files = parsed;
      } catch {
        /* fall back to the single path */
      }
    }
    if (!files && !run.audioPath) return { status: "FAILED", message: "cue has no audio file" };
    const macs = resolveRunMacs(run);
    const ids = speakerIdsForMacs(macs);
    if (ids.length === 0) return { status: "FAILED", message: "no target speakers known" };

    // An ordinary bell rings from the copy each speaker keeps in its own
    // storage, when that is switched on and every check passes (see
    // stored-playback.ts). Anything else — and any doubt — is streamed, with
    // the reason added to the Activity line when there is one worth reading.
    const emergency = run.source === "EMERGENCY";
    const interrupted = env.rtcPriority && (!emergency || env.talkbackRtc)
      ? deliveryInterrupted(run.id, emergency) : undefined;
    if (interrupted?.()) return { status: "FAILED", message: "stood down for an emergency" };
    let note: string | null = null;
    const plan = await planStoredPlay(adapter, run, ids);
    if (interrupted?.()) return { status: "FAILED", message: "stood down for an emergency" };
    if (plan.use) {
      if (env.rtcPriority) {
        await prepareSpeakers(plan.targets);
        if (interrupted?.()) return { status: "FAILED", message: "stood down for an emergency" };
      }
      const t0 = performance.now();
      const stored = summarizeStored(await playStored(adapter, plan.ringtoneId, plan.targets), plan.offline);
      if (stored.status !== "FALLBACK") {
        return {
          status: stored.status,
          httpStatus: stored.status === "SUCCESS" ? 200 : undefined,
          latencyMs: performance.now() - t0,
          message: stored.message,
          stillSounding: stored.sounding,
        };
      }
      // Every speaker said no, so nothing is playing and nothing may be:
      // streaming it now cannot ring any room twice. The speakers were claimed
      // for a bell that started at once; this one starts seconds later.
      note = stored.message;
      holdSpeakerFor(
        estimateDurationMs({ deliveryMethod: run.deliveryMethod, estimatedDurationMs: run.estimatedDurationMs }) +
          TALKBACK_RECOVERY_MS,
      );
    } else {
      note = plan.note;
    }
    const streamed = await streamRecording(run, files, ids, interrupted);
    return note ? { ...streamed, message: [streamed.message, note].filter(Boolean).join(" — ") } : streamed;
  }

  // PROTECT_NATIVE_TTS
  if (!run.ttsText) return { status: "FAILED", message: "cue has no TTS text" };
  const macs = resolveRunMacs(run);
  if (macs.length === 0) return { status: "FAILED", message: "no target speakers known" };
  if (env.rtcPriority) await prepareSpeakers(speakerIdsForMacs(macs));
  const tone = coerceTone(run.ttsTone);
  const r = await attemptWithRetry(() => adapter.speak(run.ttsText!, macs, tone));
  if (!r.ok) {
    return { status: r.uncertain ? "DELIVERY_UNCERTAIN" : "FAILED", message: r.message };
  }
  // 200 from the legacy dry run, 204 from the v2 Alarm Manager's.
  if (r.status === 200 || r.status === 204) return { status: "SUCCESS", httpStatus: r.status, latencyMs: r.ms };
  return {
    status: "FAILED",
    httpStatus: r.status,
    latencyMs: r.ms,
    message:
      r.status === 400 && /at most 120 character|"too_big"/.test(r.detail ?? "")
        ? `The speakers can say at most 120 characters at a time — this message is ${run.ttsText.length}. Split it, or record it instead.`
        : r.status === 400
          ? `HTTP 400 — Protect rejected the request (voice "${tone}"?)${r.detail ? `: ${r.detail}` : ""}`
          : `HTTP ${r.status}${r.detail ? `: ${r.detail}` : ""}`,
  };
}

/** Streams a recording to the speakers over talkback — the path every recording took before stored playback. */
async function streamRecording(run: RunRow, files: string[] | undefined, ids: string[], interrupted?: () => boolean): Promise<ExecOutcome> {
  const t0 = performance.now();
  // A speaker that is still tearing down the previous talkback session drops
  // the next one before a byte goes out. That is intermittent, and provably
  // nothing played — the same test the no-double-bell rule uses — so it is
  // safe to try again rather than report a silence nobody asked for.
  let lastErr: unknown;
  for (let attempt = 1; attempt <= TALKBACK_ATTEMPTS; attempt++) {
    if (interrupted?.()) return { status: "FAILED", message: "superseded before playback" };
    try {
      const r = await streamToSpeakers(ids, {
        ...(files ? { files } : { file: run.audioPath! }),
        directHosts: directHostsFor(ids),
        rtc: env.talkbackRtc,
        override: run.source === "EMERGENCY",
        shouldStop: interrupted,
        handoffPending: (id) => handoffToEmergency(id, run.id),
      });
      const total = r.sent.reduce((a, b) => a + b, 0);
      if (r.interrupted) return {
        status: total ? "PARTIAL" : "FAILED",
        message: `interrupted by a priority change after ${r.sent.join("/")} of ${r.frames} frames`,
      };
      if (total === 0) return { status: "FAILED", message: "no audio frames transmitted" };
      const retried =
        (attempt > 1 ? ` — after ${attempt - 1} retry` : "") + (r.late.length > 0 ? ` — ${describeLate(r.late)}` : "");
      // Some rooms heard it and some did not. Not a failure — retrying would
      // ring it twice where it did play — but never a plain success either:
      // that is how two offline speakers went unnoticed for five days.
      if (r.missed.length > 0) {
        return {
          status: "PARTIAL",
          latencyMs: performance.now() - t0,
          message:
            `${describeShortfall(r.missed, ids.length)} — streamed ${r.sent.join("/")} of ${r.frames} frames` +
            describeDirect(r.direct, ids.length) +
            describeBridged(r, ids.length) +
            retried,
        };
      }
      // Talkback is write-only: Protect acknowledges nothing, so a completed
      // transmission is the strongest claim we can honestly make.
      return {
        status: "SUCCESS",
        latencyMs: performance.now() - t0,
        message:
          `streamed ${r.sent.join("/")} frames${describeDirect(r.direct, ids.length)}` +
          describeBridged(r, ids.length) +
          " (no delivery confirmation available)" +
          retried,
      };
    } catch (err) {
      lastErr = err;
      // Only a mid-stream failure is genuinely ambiguous. A setup failure
      // (encode, auth, connect, refused session) means nothing played.
      const transmitted = err instanceof TalkbackError ? err.transmitted : true;
      if (transmitted) return { status: "DELIVERY_UNCERTAIN", message: errorDetail(err) };
      // Only a refused session is worth another go; an encode or auth
      // failure will fail the same way every time.
      const retryable = err instanceof TalkbackError && err.retryable;
      if (!retryable) return { status: "FAILED", message: errorDetail(err) };
      if (attempt < TALKBACK_ATTEMPTS) await sleep(TALKBACK_RETRY_MS);
    }
  }
  return { status: "FAILED", message: errorDetail(lastErr) };
}

/**
 * Every file a cue plays, in order. One entry for a plain recording; the
 * ordered part list for a combined announcement; null when nothing usable.
 */
export function audioPathsForCue(cue: {
  id: number;
  deliveryMethod: string;
  audioFileId: number | null;
}): string[] | null {
  if (cue.deliveryMethod === "PROTECT_TALKBACK_COMPOSITE") {
    const rows = db
      .select({ storedName: schema.audioFiles.storedName })
      .from(schema.soundCueParts)
      .innerJoin(schema.audioFiles, eq(schema.soundCueParts.audioFileId, schema.audioFiles.id))
      .where(eq(schema.soundCueParts.cueId, cue.id))
      .orderBy(asc(schema.soundCueParts.position))
      .all();
    return rows.length > 0 ? rows.map((r) => audioPath(r.storedName)) : null;
  }
  const single = audioPathForCue(cue.audioFileId);
  return single ? [single] : null;
}

export function audioPathForCue(audioFileId: number | null | undefined): string | undefined {
  if (!audioFileId) return undefined;
  const f = db
    .select({ storedName: schema.audioFiles.storedName })
    .from(schema.audioFiles)
    .where(eq(schema.audioFiles.id, audioFileId))
    .get();
  return f ? audioPath(f.storedName) : undefined;
}

/** Audio went out to at least one speaker: the run happened, if not everywhere. */
export function wasPlayed(status: RunStatus): boolean {
  return status === "SUCCESS" || status === "PARTIAL";
}

/**
 * Names the speakers a stream fell short on, for the Activity log — e.g.
 * "2 of 4 speakers missed it: Basement Gym (Protect reports it disconnected),
 * …". Names rather than frame counts: whoever reads this needs to know which
 * rooms to check.
 */
export function describeShortfall(missed: SpeakerShortfall[], targeted: number): string {
  const rows = db
    .select({ id: schema.speakers.id, name: schema.speakers.name, mac: schema.speakers.mac, state: schema.speakers.state })
    .from(schema.speakers)
    .where(inArray(schema.speakers.id, missed.map((m) => m.speakerId)))
    .all();
  const byId = new Map(rows.map((r) => [r.id, r]));
  const parts = missed.map((m) => {
    const sp = byId.get(m.speakerId);
    const why = m.partial
      ? "cut off partway"
      : sp?.state && sp.state !== "CONNECTED"
        ? `Protect reports it ${sp.state.toLowerCase()}`
        : (m.error ?? "nothing sent");
    return `${sp?.name ?? sp?.mac ?? m.speakerId} (${why})`;
  });
  return `${missed.length} of ${targeted} speakers missed it: ${parts.join(", ")}`;
}

/**
 * Names the speakers that played behind the others — e.g. "Upstairs Speaker
 * started 2.1s after the others". They heard all of it, so this is a note on
 * an otherwise good run, not a shortfall.
 */
export function describeLate(late: { speakerId: string; lateMs: number }[]): string {
  const rows = db
    .select({ id: schema.speakers.id, name: schema.speakers.name, mac: schema.speakers.mac })
    .from(schema.speakers)
    .where(inArray(schema.speakers.id, late.map((l) => l.speakerId)))
    .all();
  const byId = new Map(rows.map((r) => [r.id, r]));
  return late
    .map((l) => {
      const sp = byId.get(l.speakerId);
      return `${sp?.name ?? sp?.mac ?? l.speakerId} started ${(l.lateMs / 1000).toFixed(1)}s after the others`;
    })
    .join(", ");
}

/**
 * Each target speaker's own address, when this console is set to send audio
 * to the speakers directly: PROTECT_TALKBACK_DIRECT for one-shot deliveries
 * (the default here), PROTECT_TALKBACK_DIRECT_LOOPS for repeating alerts and
 * drill sounds, which pass their own switch. A speaker whose address is not
 * known yet is simply left out, and goes through Protect as before.
 */
export function directHostsFor(ids: string[], enabled = env.talkbackDirect): Map<string, string> | undefined {
  if (!enabled || ids.length === 0) return undefined;
  const rows = db
    .select({ id: schema.speakers.id, host: schema.speakers.host })
    .from(schema.speakers)
    .where(inArray(schema.speakers.id, ids))
    .all();
  const hosts = new Map<string, string>();
  for (const r of rows) if (r.host && isIPv4(r.host)) hosts.set(r.id, r.host);
  return hosts.size > 0 ? hosts : undefined;
}

/** Keep a channel only for a recorded successor that can use it in this room. */
export function handoffToEmergency(speakerId?: string, currentRunId?: number): boolean {
  const targets = incomingOnce(currentRunId);
  if (targets) return speakerId ? targets.has(speakerId) : targets.size > 0;
  if (!env.talkbackRtcLoops) return false;
  const state = getSystemState();
  if (!alertKey(state)) return false;
  const cue = db.select().from(schema.soundCues).where(eq(schema.soundCues.id, state.alertCueId!)).get();
  if (!cue || !isTalkback(cue.deliveryMethod)) return false;
  const ids = speakerIdsForMacs(resolveTargetMacs(cue.zoneId));
  const direct = directHostsFor(ids, env.talkbackDirectLoops);
  return ids.some(id => (!speakerId || id === speakerId) && !direct?.has(id));
}

/** Says which way the audio travelled — it decides what a later skip can be blamed on. */
export function describeDirect(direct: number | undefined, targeted: number): string {
  if (!direct) return "";
  return direct >= targeted ? " directly to the speakers" : ` (${direct} of ${targeted} speakers directly)`;
}

/**
 * Says when the audio rode the console's data channel — and, when it was meant
 * to and could not, that it was relayed through Protect instead and why. A
 * skip on a delivery that fell back is Protect's pause again, not a new fault.
 */
export function describeBridged(r: { bridged?: number; bridgeError?: string }, targeted: number): string {
  const n = r.bridged ?? 0;
  const fellBack = r.bridgeError ? ` relayed through Protect instead (${r.bridgeError})` : "";
  if (n >= targeted && n > 0) return " over the console's data channel";
  if (n > 0) return ` (${n} of ${targeted} speakers over the console's data channel${fellBack ? `; the rest${fellBack}` : ""})`;
  return fellBack ? ` — data channel unavailable,${fellBack}` : "";
}

/** Talkback addresses speakers by Protect id; zones store MACs. */
function speakerIdsForMacs(macs: string[]): string[] {
  if (macs.length === 0) return [];
  return db
    .select({ id: schema.speakers.id })
    .from(schema.speakers)
    .where(inArray(schema.speakers.mac, macs))
    .all()
    .map((s) => s.id);
}

function auditAction(run: RunRow): string {
  if (run.source === "EMERGENCY") return "emergency.executed";
  if (run.source === "DRILL") return "drill.step";
  if (run.source === "MANUAL") return "cue.executed";
  return "bell.executed";
}

/** Executes a run that is already CLAIMED; writes the terminal status + audit. */
export async function executeClaimedRun(adapter: ProtectAdapter, runId: number): Promise<ExecOutcome> {
  const run = db.select().from(schema.scheduledRuns).where(eq(schema.scheduledRuns.id, runId)).get();
  if (!run) throw new Error(`run ${runId} not found`);
  if (run.status !== "CLAIMED") throw new Error(`run ${runId} is ${run.status}, expected CLAIMED`);

  db.update(schema.scheduledRuns)
    .set({ status: "EXECUTING" })
    .where(eq(schema.scheduledRuns.id, runId))
    .run();

  // One cue at a time: overlapping playback is silently dropped by the speaker
  // (talkback) or rejected with HTTP 500 (TTS). Scheduled bells wait longer
  // than manual triggers — a bell two seconds late is fine, a hung button is not.
  const playMs = estimateDurationMs({
    deliveryMethod: run.deliveryMethod,
    ttsText: run.ttsText,
    estimatedDurationMs: run.estimatedDurationMs,
  });
  // A recording holds the speaker for its own length plus the talkback
  // recovery window, so whatever comes next cannot open a session too soon and
  // lose its opening seconds.
  const durationMs =
    run.deliveryMethod === "PROTECT_TALKBACK_AUDIO"
      ? playMs + (TALKBACK_RECOVERY_MS - COOLDOWN_MS)
      : playMs;
  // Drill steps are as patient as scheduled bells: the sequence is timed, and
  // a step giving up after 4s would leave a gap mid-drill. They deliberately
  // do NOT preempt like emergencies — practice must never shove a real alert
  // off the speaker.
  const maxWaitMs = run.source === "SCHEDULE" || run.source === "DRILL" ? 15_000 : 4_000;

  // Emergencies take the speaker immediately rather than queueing behind a
  // bell or announcement. Everything else waits its turn.
  const isEmergency = run.source === "EMERGENCY";
  const emergencyRecording = env.talkbackRtc && isEmergency && run.deliveryMethod === "PROTECT_TALKBACK_AUDIO";
  let outcome: ExecOutcome;
  if (emergencyRecording) {
    const ids = speakerIdsForMacs(resolveRunMacs(run));
    const direct = directHostsFor(ids);
    beginOnce(run.id, ids.filter(id => !direct?.has(id)));
  }
  try {
    if (isEmergency) forceClaimSpeaker(durationMs);

    if (!isEmergency && !(await acquireSpeaker(durationMs, maxWaitMs))) {
      outcome = {
        status: "FAILED",
        message: `speaker busy — another cue was still playing after ${maxWaitMs / 1000}s`,
      };
    } else {
      try {
        outcome = await performDelivery(adapter, run);
        // The device itself rejects playback while it is still sounding
        // (Protect answers 5xx). That is not something the lock can override, so
        // an emergency keeps trying for a few seconds until the speaker frees up.
        // A 5xx means the device refused because it is still sounding — nothing
        // played, so retrying cannot double up.
        const retriesWhenBusy = isEmergency || run.source === "DRILL";
        if (retriesWhenBusy && outcome.status === "FAILED" && (outcome.httpStatus ?? 0) >= 500) {
          const deadline =
            Date.now() + (run.source === "DRILL" ? DRILL_BUSY_RETRY_MS : PREEMPT_RETRY_MS);
          while (Date.now() < deadline) {
            await sleep(1500);
            outcome = await performDelivery(adapter, run);
            if (outcome.status !== "FAILED" || (outcome.httpStatus ?? 0) < 500) break;
          }
        }
      } catch (err) {
        outcome = { status: "FAILED", message: errorDetail(err) };
      }
      // A failure means nothing is playing; free the speaker immediately. A
      // partial delivery did play, so it keeps the recovery window like a success.
      // "Uncertain" from stored playback is the exception: some rooms are ringing.
      if (!wasPlayed(outcome.status) && !outcome.stillSounding) {
        if (!env.rtcPriority || !emergencyPending()) releaseSpeaker();
      }
      // A stored bell has only just begun when its answers are in — and the last
      // speaker to answer (a second try, a slow one) begins last. Its whole
      // length, then the recovery window, are counted from here.
      else if (outcome.stillSounding) holdSpeakerFor(playMs + TALKBACK_RECOVERY_MS);
      // A recording's recovery window is counted from when it actually ended,
      // not from when the estimate said it would.
      else if (run.deliveryMethod === "PROTECT_TALKBACK_AUDIO") holdSpeakerFor(TALKBACK_RECOVERY_MS);
    }
  } finally {
    if (emergencyRecording) endOnce(run.id);
  }

  db.update(schema.scheduledRuns)
    .set({
      status: outcome.status,
      executedAt: Date.now(),
      httpStatus: outcome.httpStatus,
      latencyMs: outcome.latencyMs === undefined ? undefined : Math.round(outcome.latencyMs * 10) / 10,
      resultMessage: outcome.message,
    })
    .where(eq(schema.scheduledRuns.id, runId))
    .run();

  writeAudit({
    userId: run.requestedBy,
    action: auditAction(run),
    targetType: "run",
    targetId: runId,
    isEmergency: run.source === "EMERGENCY",
    detail: { cue: run.cueName, method: run.deliveryMethod, status: outcome.status, message: outcome.message },
  });

  return outcome;
}

export interface ManualTrigger {
  source: "MANUAL" | "EMERGENCY";
  requestedBy: number;
  cue?: typeof schema.soundCues.$inferSelect;
  adhoc?: { ttsText: string; ttsTone: string; targetMacs: string[] };
  /** Play an uploaded file directly, without a saved cue. */
  audioFile?: { name: string; path: string; durationMs?: number | null };
  /** Re-trigger: copy the delivery snapshot of a previous run. */
  copyOf?: RunRow;
  localDate: string;
  localTime: string;
}

// Web and worker share SQLite, but only one process can own a live channel.
// Offer a recording briefly to the worker. Both sides must win the same
// conditional update before starting it. Once accepted, never replay on a
// lost response. A stale offer is never eligible for a later worker restart.
const OFFER_MS = 600;
const offered = "Waiting for the playback worker";
export const WORKER_PLAYING = "Playback worker accepted the recording";
const runs = schema.scheduledRuns;
const available = () => and(eq(runs.status, "CLAIMED"), isNull(runs.claimedAt),
  eq(runs.deliveryMethod, "PROTECT_TALKBACK_AUDIO"), eq(runs.resultMessage, offered));

function takeOffer(id: number, worker: boolean): boolean {
  const now = Date.now();
  return db.update(runs).set({ claimedAt: now, resultMessage: worker ? WORKER_PLAYING : null })
    .where(and(eq(runs.id, id), available(), worker ? gte(runs.createdAt, now - OFFER_MS) : undefined))
    .run().changes === 1;
}

export function acceptManualRecordings(adapter: ProtectAdapter, onEmergency: () => void): void {
  const pending = db.select({ id: runs.id, source: runs.source }).from(runs)
    .where(and(available(), gte(runs.createdAt, Date.now() - OFFER_MS))).orderBy(asc(runs.id)).all();
  for (const row of pending) {
    if (!takeOffer(row.id, true)) continue;
    if (row.source === "EMERGENCY") onEmergency();
    void executeClaimedRun(adapter, row.id).catch((err) => {
      db.update(runs).set({ status: "DELIVERY_UNCERTAIN", executedAt: Date.now(), resultMessage: errorDetail(err) })
        .where(eq(runs.id, row.id)).run();
    });
  }
}

async function awaitManualRecording(adapter: ProtectAdapter, id: number): Promise<ExecOutcome> {
  const deadline = Date.now() + OFFER_MS;
  for (;;) {
    const row = db.select().from(runs).where(eq(runs.id, id)).get();
    if (!row) return { status: "DELIVERY_UNCERTAIN", message: "playback record missing" };
    if (row.status !== "CLAIMED" && row.status !== "EXECUTING") {
      return { status: row.status, message: row.resultMessage ?? undefined,
        httpStatus: row.httpStatus ?? undefined, latencyMs: row.latencyMs ?? undefined };
    }
    if (row.claimedAt === null && Date.now() >= deadline && takeOffer(id, false)) {
      return executeClaimedRun(adapter, id);
    }
    if (row.claimedAt !== null && Date.now() - Math.max(getSystemState().workerHeartbeatAt ?? 0, row.claimedAt) > 20_000) {
      return { status: "DELIVERY_UNCERTAIN", message: "worker stopped responding after accepting playback" };
    }
    await sleep(row.claimedAt === null ? 25 : 100);
  }
}

export async function triggerManualRun(adapter: ProtectAdapter, t: ManualTrigger): Promise<{ runId: number; outcome: ExecOutcome }> {
  const now = Date.now();
  const base = {
    source: t.source,
    scheduledAtUtc: now,
    localDate: t.localDate,
    localTime: t.localTime,
    status: "CLAIMED" as const,
    claimedAt: now,
    requestedBy: t.requestedBy,
    createdAt: now,
  };
  const cuePaths = t.cue ? audioPathsForCue(t.cue) : null;
  const values = t.cue
    ? {
        ...base,
        cueId: t.cue.id,
        cueName: t.cue.name,
        // A combined announcement is delivered as one spliced talkback run:
        // the row carries the flattened file list, never the cue type.
        deliveryMethod:
          t.cue.deliveryMethod === "PROTECT_TALKBACK_COMPOSITE"
            ? ("PROTECT_TALKBACK_AUDIO" as const)
            : t.cue.deliveryMethod,
        webhookId: t.cue.webhookId,
        ttsText: t.cue.ttsText,
        ttsTone: t.cue.ttsTone,
        audioPath: cuePaths?.length === 1 ? cuePaths[0] : null,
        audioPaths: cuePaths && cuePaths.length > 1 ? JSON.stringify(cuePaths) : null,
        estimatedDurationMs: t.cue.estimatedDurationMs,
      }
    : t.audioFile
      ? {
          ...base,
          cueName: t.audioFile.name,
          deliveryMethod: "PROTECT_TALKBACK_AUDIO" as const,
          audioPath: t.audioFile.path,
          estimatedDurationMs: t.audioFile.durationMs ?? null,
        }
      : t.copyOf
      ? {
          ...base,
          cueId: t.copyOf.cueId,
          cueName: `${t.copyOf.cueName ?? "run"} (re-trigger)`,
          deliveryMethod: t.copyOf.deliveryMethod,
          webhookId: t.copyOf.webhookId,
          ttsText: t.copyOf.ttsText,
          ttsTone: t.copyOf.ttsTone,
          // A recording is its file: without these a re-triggered bell or
          // announcement had nothing to play.
          audioPath: t.copyOf.audioPath,
          audioPaths: t.copyOf.audioPaths,
          estimatedDurationMs: t.copyOf.estimatedDurationMs,
          targetMacs: t.copyOf.targetMacs,
        }
      : {
          ...base,
          cueName: "(typed announcement)",
          deliveryMethod: "PROTECT_NATIVE_TTS" as const,
          ttsText: t.adhoc!.ttsText,
          ttsTone: t.adhoc!.ttsTone,
          targetMacs: JSON.stringify(t.adhoc!.targetMacs),
        };

  const offer = env.talkbackRtc && values.deliveryMethod === "PROTECT_TALKBACK_AUDIO";
  const inserted = db.insert(runs).values(offer ? { ...values, claimedAt: null, resultMessage: offered } : values)
    .returning({ id: runs.id }).get();
  const outcome = offer ? await awaitManualRecording(adapter, inserted.id) : await executeClaimedRun(adapter, inserted.id);
  return { runId: inserted.id, outcome };
}
