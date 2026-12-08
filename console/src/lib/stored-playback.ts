/**
 * Stored playback — an ordinary bell rings from a copy of its sound that each
 * speaker keeps in its own storage, instead of being streamed to it.
 *
 * Why: a stream is relayed frame by frame through Protect, and Protect stops
 * relaying whenever its main thread pauses (it forces a garbage collection
 * every five minutes), so a streamed bell can stutter. A speaker playing its
 * own copy needs nothing from the network once it has been told to start. It
 * also answers the command, which a stream never does.
 *
 * Scope: scheduled bells, and manual plays of a bell's sound. Emergency
 * alerts, drills and announcements keep streaming; nothing here touches them.
 *
 * The calls are undocumented, so three things must hold before a bell uses
 * them — otherwise it is streamed exactly as before:
 *  - the switch, PROTECT_STORED_PLAYBACK, off by default;
 *  - the versions it was heard working on, PROTECT_STORED_PLAYBACK_TESTED: a
 *    Protect or speaker firmware update sends bells back to streaming until
 *    someone has listened again;
 *  - each speaker's own list of stored sounds, read before every bell. Protect
 *    answers "ok" and plays nothing for a sound the speaker was never given.
 *
 * The no-double-bell rule applies per speaker: one that accepted the bell, or
 * that may have, is never asked again.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { and, asc, desc, eq, gt, inArray, lt } from "drizzle-orm";
import { env } from "@/env";
import { audioPath, probeDurationMs } from "@/lib/audio";
import { db, schema } from "@/lib/db/client";
import type { ProtectAdapter } from "@/lib/protect/adapter";
import { errorDetail, isPreTransmission } from "@/lib/protect/errors";
import { STORED_PLAY_TIMEOUT_MS, type PrivateSpeaker, type RingtoneFile } from "@/lib/protect/private";
import { COOLDOWN_MS, tryClaimSpeaker } from "@/lib/speaker-lock";
import { getSetting, getSystemState, setSetting } from "@/lib/state";

/** Where the console remembers which Protect file holds which sound. */
export const COPIES_SETTING = "storedPlayback.copies";

/**
 * Protect holds twelve custom sound files and makes two from every upload, so
 * the console keeps well inside that: a school rarely has more than one bell.
 * Further bell sounds are simply streamed.
 */
export const MAX_COPIES = 4;

/** Protect refuses a sound file over 1 MB. */
const MAX_STORED_BYTES = 1_000_000;

/**
 * A speaker downloads a newly assigned sound in 1–4 s, and downloads its
 * whole list again each time it reconnects; give it a minute either way.
 */
const SETTLE_MS = 60_000;

/** How long a bell waits to learn Protect's version and the speakers' lists before it is streamed instead. */
const BELL_TIME_READ_MS = 4_000;

/**
 * The speakers are claimed this long (plus the lock's own two-second cushion)
 * while their lists are changed, so that nothing starts playing into a
 * download. Kept under the four seconds a button press waits for the
 * speakers: housekeeping may make a press wait its turn, never refuse it.
 *
 * Every change is sent inside this first part of the claim, so that Protect
 * and a speaker told to download always have the cushion left to finish in.
 * What does not fit is left for the next pass.
 */
const SYNC_HOLD_MS = 1_500;

/** A change is not started with less than this left before its deadline. */
const SYNC_MIN_CALL_MS = 400;

/**
 * A speaker that refuses answers at once (41–296 ms in every test). Protect
 * gives a speaker 5 s to answer before reporting a failure of its own, and by
 * then the speaker may well have started — so a failure that took this long
 * is "no clear answer", never "refused".
 */
export const SLOW_ANSWER_MS = 3_000;

/** How long a refusing speaker is left alone before its one second try. */
export const RETRY_DELAY_MS = 2_000;

/** A speaker that took this long to say yes rang noticeably after the others. */
const LATE_ANSWER_MS = 1_500;

/** Standard MP3 bit rates, best first; the first that fits under the limit is used. */
const MP3_KBPS = [192, 160, 128, 112, 96, 80, 64];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The promise's own result, or a failure once `ms` have passed without one. */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer after ${Math.round(ms / 1000)}s`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export interface StoredCopy {
  /** SHA-256 of the console's own file: what "this sound" means here. */
  sha256: string;
  /** Protect's id for the MP3 the speakers download. */
  ringtoneId: string;
  /** Whatever else Protect made from the same upload; removed along with it. */
  siblingIds: string[];
  sourcePath: string;
  /** When it was last added to a speaker's list — downloads need a moment. */
  assignedAt: number;
}

export function readCopies(): StoredCopy[] {
  const raw = getSetting<unknown>(COPIES_SETTING, []);
  if (!Array.isArray(raw)) return [];
  const out: StoredCopy[] = [];
  for (const c of raw as Partial<StoredCopy>[]) {
    if (!c || typeof c !== "object" || typeof c.sha256 !== "string" || typeof c.ringtoneId !== "string") continue;
    out.push({
      sha256: c.sha256,
      ringtoneId: c.ringtoneId,
      siblingIds: Array.isArray(c.siblingIds) ? c.siblingIds.filter((x): x is string => typeof x === "string") : [],
      sourcePath: typeof c.sourcePath === "string" ? c.sourcePath : "",
      assignedAt: typeof c.assignedAt === "number" ? c.assignedAt : 0,
    });
  }
  return out;
}

/** The versions stored playback was heard working on, from the setting. */
export function testedVersions(): { protect: string; firmware: string } | null {
  const m = /^([^/\s]+)\s*\/\s*([^/\s]+)$/.exec(env.storedPlaybackTested);
  return m ? { protect: m[1], firmware: m[2] } : null;
}

function currentProtectVersion(): string | null {
  const last = db
    .select({ v: schema.protectVersions.protectVersion })
    .from(schema.protectVersions)
    .orderBy(desc(schema.protectVersions.id))
    .limit(1)
    .get();
  return last?.v ?? null;
}

/**
 * Whether stored playback may be used at all right now. A null reason means
 * it is simply switched off; any other reason is worth telling someone.
 *
 * The Protect version here is the one the health poll last recorded (at most
 * half a minute old). That is enough for keeping copies in place; a bell asks
 * Protect itself as well — see planStoredPlay.
 */
export function storedPlaybackGate():
  | { open: true; tested: { protect: string; firmware: string } }
  | { open: false; reason: string | null } {
  if (!env.storedPlayback) return { open: false, reason: null };
  const tested = testedVersions();
  if (!tested) {
    return {
      open: false,
      reason: 'PROTECT_STORED_PLAYBACK_TESTED is not set (expected "<Protect version>/<speaker firmware>")',
    };
  }
  const current = currentProtectVersion();
  if (!current) return { open: false, reason: "the Protect version is not known yet" };
  if (current !== tested.protect) {
    return { open: false, reason: `Protect is now ${current}; it was tested on ${tested.protect}` };
  }
  return { open: true, tested };
}

function sha256OfFile(path: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

/** The name the console gives its uploads, so it can recognise them later. */
const ownName = (sha256: string) => `bell-console-${sha256.slice(0, 20)}`;

/** An upload's id is its file name; Protect's built-in sounds carry the extension only in `name`. */
const isMp3 = (f: RingtoneFile) => [f.id, f.name].some((n) => typeof n === "string" && n.toLowerCase().endsWith(".mp3"));

function audioListOf(sp: PrivateSpeaker): string[] {
  return Array.isArray(sp.audioList) ? sp.audioList.filter((x): x is string => typeof x === "string") : [];
}

/**
 * The sounds that scheduled bells play: the recording behind every bell
 * event, emergency sounds excluded. Identified by content, so replacing a
 * bell's audio makes it a different sound here. `unreadable` lists recordings
 * that could not be read just now — which says nothing about whether their
 * copies are still wanted.
 */
export function bellSources(): { sources: { path: string; sha256: string }[]; unreadable: string[] } {
  const rows = db
    .selectDistinct({ id: schema.audioFiles.id, storedName: schema.audioFiles.storedName })
    .from(schema.bellEvents)
    .innerJoin(schema.soundCues, eq(schema.bellEvents.cueId, schema.soundCues.id))
    .innerJoin(schema.audioFiles, eq(schema.soundCues.audioFileId, schema.audioFiles.id))
    .where(and(eq(schema.soundCues.deliveryMethod, "PROTECT_TALKBACK_AUDIO"), eq(schema.soundCues.isEmergency, false)))
    .orderBy(asc(schema.audioFiles.id))
    .all();
  const out: { path: string; sha256: string }[] = [];
  const unreadable: string[] = [];
  for (const r of rows) {
    const path = audioPath(r.storedName);
    const sha256 = sha256OfFile(path);
    if (!sha256) unreadable.push(path);
    else if (!out.some((o) => o.sha256 === sha256)) out.push({ path, sha256 });
  }
  return { sources: out.slice(0, MAX_COPIES), unreadable };
}

/**
 * Re-encodes a recording as the MP3 the speakers were tested with (mono,
 * 44.1 kHz, no tags), at the best bit rate that keeps it under Protect's limit.
 */
export async function encodeForSpeaker(file: string): Promise<Buffer> {
  const durationMs = await probeDurationMs(file);
  if (!durationMs) throw new Error("could not read the recording's length");
  const fits = Math.floor((MAX_STORED_BYTES * 0.97 * 8) / (durationMs / 1000) / 1000);
  const kbps = MP3_KBPS.find((k) => k <= fits);
  if (!kbps) throw new Error(`too long to store on a speaker (${Math.round(durationMs / 1000)}s)`);
  const argv = [
    "-hide_banner", "-loglevel", "error",
    "-i", file,
    "-vn", "-ac", "1", "-ar", "44100",
    "-codec:a", "libmp3lame", "-b:a", `${kbps}k`,
    "-id3v2_version", "0", "-write_xing", "0",
    "-f", "mp3", "pipe:1",
  ];
  // turbopackIgnore: ffmpeg is a system binary, not a project file.
  const ff = spawn(/* turbopackIgnore: true */ env.ffmpegPath, argv, { stdio: ["ignore", "pipe", "pipe"] });
  const chunks: Buffer[] = [];
  let stderr = "";
  ff.stdout.on("data", (c: Buffer) => chunks.push(c));
  ff.stderr.on("data", (d) => (stderr += String(d)));
  const code = await new Promise<number>((res) => {
    ff.on("error", () => res(-1));
    ff.on("close", (c) => res(c ?? -1));
  });
  if (code !== 0) throw new Error(`ffmpeg could not encode it: ${stderr.slice(0, 300) || "ffmpeg did not run"}`);
  const mp3 = Buffer.concat(chunks);
  if (mp3.length === 0) throw new Error("ffmpeg produced no audio");
  if (mp3.length > MAX_STORED_BYTES) throw new Error(`still ${mp3.length} bytes after encoding; the limit is 1 MB`);
  return mp3;
}

export interface SyncReport {
  /** False when the pass was skipped; `reason` then says why (absent = switched off). */
  ran: boolean;
  reason?: string;
  /**
   * Not started, or stopped part-way, because the speakers were in use or the
   * pass ran out of its time with them — worth trying again soon.
   */
  busy?: boolean;
  uploaded: number;
  removed: number;
  /** Speakers whose list of stored sounds was changed. */
  assigned: number;
  errors: string[];
}

/** A change to a speaker's stored sounds must never land on top of a sound. */
function speakersInUse(now: number): string | null {
  const s = getSystemState();
  if (s.alertCueId != null) return "an emergency alert is active";
  if (s.drillSequenceId != null) return "a drill is running";
  if ((s.speakerBusyUntil ?? 0) > now) return "the speakers are in use";
  const soon = db
    .select({ id: schema.scheduledRuns.id })
    .from(schema.scheduledRuns)
    .where(
      and(
        inArray(schema.scheduledRuns.status, ["PENDING", "CLAIMED", "EXECUTING"]),
        gt(schema.scheduledRuns.scheduledAtUtc, now - 30_000),
        lt(schema.scheduledRuns.scheduledAtUtc, now + 90_000),
      ),
    )
    .limit(1)
    .get();
  return soon ? "a bell is due" : null;
}

/**
 * One pass of keeping the speakers' copies current: every bell sound is in
 * Protect's library and on every speaker's list, and the console's copies of
 * sounds no bell uses any more are taken away. Run from the worker, never at
 * bell time — a bell only ever reads what this left behind.
 *
 * Other people's sounds are never touched: the console removes only files it
 * uploaded itself, and only its own entries from a speaker's list.
 */
export async function syncStoredCopies(
  adapter: ProtectAdapter,
  encode: (file: string) => Promise<Buffer> = encodeForSpeaker,
): Promise<SyncReport> {
  const report: SyncReport = { ran: false, uploaded: 0, removed: 0, assigned: 0, errors: [] };
  const gate = storedPlaybackGate();
  if (!gate.open) return gate.reason ? { ...report, reason: gate.reason } : report;
  const now = Date.now();
  const inUse = speakersInUse(now);
  if (inUse) return { ...report, reason: inUse, busy: true };
  report.ran = true;

  const { sources: wanted, unreadable } = bellSources();
  for (const path of unreadable) report.errors.push(`could not read ${basename(path)}`);
  const wantedShas = new Set(wanted.map((w) => w.sha256));
  const files = await adapter.listRingtones();
  const present = new Set(files.map((f) => f.id));
  const recorded = readCopies();
  // A copy whose MP3 is gone from Protect cannot be played: its sound is
  // uploaded afresh below. If something else made from the same upload is
  // still there (a twin that would not delete, say), the record stays until
  // that has been cleared away too — otherwise it would sit in Protect for
  // good, taking up one of its few places.
  const copies = recorded.filter((c) => present.has(c.ringtoneId));
  const remnants = recorded.filter((c) => !present.has(c.ringtoneId) && c.siblingIds.some((id) => present.has(id)));

  // 1. Every bell sound has a copy: one already known, one recognised by its
  //    name (after a restored database), or one uploaded now.
  for (const w of wanted) {
    if (copies.some((c) => c.sha256 === w.sha256)) continue;
    const name = ownName(w.sha256);
    try {
      let made = files.filter((f) => f.originalName === name);
      if (!made.some(isMp3)) {
        made = await adapter.uploadRingtone(await encode(w.path), `${name}.mp3`);
        report.uploaded++;
      }
      const mp3 = made.find(isMp3);
      if (!mp3) throw new Error("Protect returned no MP3 for the upload");
      copies.push({
        sha256: w.sha256,
        ringtoneId: mp3.id,
        siblingIds: made.filter((f) => f.id !== mp3.id).map((f) => f.id),
        sourcePath: w.path,
        // Not on any speaker yet; stamped when it is first added to a list.
        assignedAt: 0,
      });
    } catch (err) {
      report.errors.push(`could not store ${basename(w.path)}: ${errorDetail(err)}`);
    }
  }

  // 2. What is no longer wanted: the console's own copies of sounds no bell
  //    uses. Only files this console recorded uploading are ever removed — a
  //    file that merely carries the console's name may be another console's.
  //    Nothing is taken away on a pass that could not read one of the
  //    recordings: its copy would look unwanted only because the console
  //    could not see the original.
  const tidy = unreadable.length === 0;
  const keep = tidy ? copies.filter((c) => wantedShas.has(c.sha256)) : copies;
  // Never a file that a copy being kept counts as its own.
  const kept = new Set(keep.flatMap((c) => [c.ringtoneId, ...c.siblingIds]));
  const staleIds = new Set<string>();
  if (tidy) {
    for (const c of [...copies.filter((x) => !wantedShas.has(x.sha256)), ...remnants]) {
      for (const id of [c.ringtoneId, ...c.siblingIds]) if (!kept.has(id)) staleIds.add(id);
    }
  }

  // 3. Work out what each speaker's list should become: every wanted copy,
  //    none of the stale ones, everything else as it was.
  const wantedIds = keep.filter((c) => wantedShas.has(c.sha256)).map((c) => c.ringtoneId);
  const known = new Set(db.select({ id: schema.speakers.id }).from(schema.speakers).all().map((r) => r.id));
  let speakersNow: PrivateSpeaker[] = [];
  try {
    speakersNow = await adapter.listPrivateSpeakers();
  } catch (err) {
    report.errors.push(`could not read the speakers' stored sounds: ${errorDetail(err)}`);
  }
  const listChanges: { speaker: PrivateSpeaker; next: string[]; added: string[] }[] = [];
  for (const sp of speakersNow) {
    if (!known.has(sp.id)) continue;
    const current = audioListOf(sp);
    const added = wantedIds.filter((id) => !current.includes(id));
    const next = [...current.filter((id) => !staleIds.has(id)), ...added];
    if (added.length > 0 || next.length !== current.length) listChanges.push({ speaker: sp, next, added });
  }
  const deletions = [...staleIds].filter((id) => present.has(id));

  const deleted = new Set<string>();
  if (listChanges.length > 0 || deletions.length > 0) {
    // Encoding and uploading take time, and something may have started since
    // this pass looked. Changing a list makes a speaker download: claim the
    // speakers for that, exactly as a sound would, or leave it for next time.
    const claimedAt = Date.now();
    const inUseNow =
      speakersInUse(claimedAt) ?? (tryClaimSpeaker(SYNC_HOLD_MS, claimedAt) === null ? null : "the speakers are in use");
    if (inUseNow) {
      // What was uploaded is remembered; nothing on the speakers was touched.
      setSetting(COPIES_SETTING, [...copies, ...remnants]);
      return { ...report, reason: inUseNow, busy: true };
    }

    // The claim is all the time this pass has. Before every change it checks
    // that the claim is still its own — an alert takes the speakers without
    // asking, and anything else may take them the moment the claim ends — and
    // that there is time left; each request is cut off at the deadline.
    const changeBy = claimedAt + SYNC_HOLD_MS;
    const claimedUntil = changeBy + COOLDOWN_MS;
    const cutShort = (): { why: string } | { ms: number } => {
      const state = getSystemState();
      if (state.alertCueId != null || state.drillSequenceId != null || state.speakerBusyUntil !== claimedUntil) {
        return { why: "the speakers are in use" };
      }
      const ms = changeBy - Date.now();
      return ms < SYNC_MIN_CALL_MS ? { why: "its time with the speakers ran out" } : { ms };
    };
    let stopped: string | undefined;

    for (const { speaker, next, added } of listChanges) {
      const go = cutShort();
      if ("why" in go) {
        stopped = go.why;
        break;
      }
      // The download starts now, not when this pass started.
      const downloading = () => {
        for (const c of keep) if (added.includes(c.ringtoneId)) c.assignedAt = Date.now();
      };
      try {
        await adapter.setSpeakerAudioList(speaker.id, next, go.ms);
        report.assigned++;
        downloading();
      } catch (err) {
        // Cut off or dropped on the way, Protect may have made the change all
        // the same: the speaker is given its minute unless nothing was sent.
        if (!isPreTransmission(err)) downloading();
        report.errors.push(`could not update ${speaker.name ?? speaker.id}: ${errorDetail(err)}`);
      }
    }

    // 4. Take the stale files out of Protect (which also takes them off any
    //    speaker's list). One that will not go stays on record and is tried
    //    again next pass.
    for (const id of stopped ? [] : deletions) {
      const go = cutShort();
      if ("why" in go) {
        stopped = go.why;
        break;
      }
      try {
        await adapter.deleteRingtone(id, go.ms);
        report.removed++;
        deleted.add(id);
      } catch (err) {
        report.errors.push(`could not remove ${id}: ${errorDetail(err)}`);
      }
    }
    if (stopped) {
      report.busy = true;
      report.reason = stopped;
    }
  }

  // A record stays for as long as a file only it names is still in Protect, so
  // nothing the console uploaded is forgotten there. The copies in use come
  // first: a bell looks its sound up from the front.
  const leftovers = [...copies.filter((c) => !keep.includes(c)), ...remnants].filter((c) =>
    [c.ringtoneId, ...c.siblingIds].some((id) => present.has(id) && !deleted.has(id) && !kept.has(id)),
  );
  setSetting(COPIES_SETTING, [...keep, ...leftovers]);
  return report;
}

export type StoredPlan =
  | {
      use: true;
      ringtoneId: string;
      /** Speakers to ask. */
      targets: string[];
      /** Target speakers Protect has as disconnected: named as missed, not asked. */
      offline: string[];
    }
  /** `note`: why a bell that could have used its stored copy is being streamed. */
  | { use: false; note: string | null };

const STREAMED: StoredPlan = { use: false, note: null };

function speakerNames(ids: string[]): Map<string, string> {
  if (ids.length === 0) return new Map();
  const rows = db
    .select({ id: schema.speakers.id, name: schema.speakers.name, mac: schema.speakers.mac })
    .from(schema.speakers)
    .where(inArray(schema.speakers.id, ids))
    .all();
  return new Map(rows.map((r) => [r.id, r.name ?? r.mac]));
}

/**
 * Decides, at bell time, whether this run rings from the speakers' own copy.
 * Reads only: the console's record of the copy, and one request for the
 * speakers' current state. Never throws — any doubt means "stream it".
 */
export async function planStoredPlay(
  adapter: ProtectAdapter,
  run: { source: string; audioPath: string | null; audioPaths: string | null },
  speakerIds: string[],
): Promise<StoredPlan> {
  try {
    if (!env.storedPlayback) return STREAMED;
    // Emergencies and drills are the path that must not change under anyone.
    if (run.source !== "SCHEDULE" && run.source !== "MANUAL") return STREAMED;
    // Several files spliced into one stream are not one stored sound.
    if (run.audioPaths || !run.audioPath || speakerIds.length === 0) return STREAMED;
    const sha256 = sha256OfFile(run.audioPath);
    if (!sha256) return STREAMED;
    const copy = readCopies().find((c) => c.sha256 === sha256);
    // A manual play of anything that is not a bell sound: nothing to say.
    if (!copy && run.source !== "SCHEDULE") return STREAMED;

    const say = (why: string): StoredPlan => ({ use: false, note: `stored playback not used: ${why}` });
    const gate = storedPlaybackGate();
    if (!gate.open) return gate.reason ? say(gate.reason) : STREAMED;
    if (!copy) return say("this sound has no stored copy yet");
    if (Date.now() - copy.assignedAt < SETTLE_MS) return say("the stored copy was assigned less than a minute ago");

    // Asked of Protect itself, now: the recorded version can be half a minute
    // behind, and a bell must not be the first thing to try a new Protect.
    const [meta, list] = await Promise.allSettled([
      within(adapter.metaInfo(), BELL_TIME_READ_MS),
      within(adapter.listPrivateSpeakers(), BELL_TIME_READ_MS),
    ]);
    if (meta.status === "rejected") return say(`could not read Protect's version (${errorDetail(meta.reason)})`);
    const live = meta.value?.body?.applicationVersion;
    if (typeof live !== "string" || !live) return say("could not read Protect's version");
    if (live !== gate.tested.protect) return say(`Protect is now ${live}; it was tested on ${gate.tested.protect}`);
    if (list.status === "rejected") return say(`could not read the speakers' stored sounds (${errorDetail(list.reason)})`);
    const speakersNow = list.value;
    const names = speakerNames(speakerIds);
    const byId = new Map(speakersNow.map((s) => [s.id, s]));
    const targets: string[] = [];
    const offline: string[] = [];
    for (const id of speakerIds) {
      const sp = byId.get(id);
      const name = sp?.name ?? names.get(id) ?? id;
      if (!sp) return say(`${name} is not in Protect's speaker list`);
      if (sp.state !== "CONNECTED") {
        offline.push(id);
        continue;
      }
      if (sp.firmwareVersion !== gate.tested.firmware) {
        return say(`${name} runs firmware ${sp.firmwareVersion ?? "unknown"}; it was tested on ${gate.tested.firmware}`);
      }
      if (!audioListOf(sp).includes(copy.ringtoneId)) return say(`${name} does not hold the stored copy`);
      // Its list says it holds the sound, but a speaker that has only just
      // come back is still downloading everything on that list.
      if (typeof sp.connectedSince === "number" && Date.now() - sp.connectedSince < SETTLE_MS) {
        return say(`${name} reconnected less than a minute ago`);
      }
      targets.push(id);
    }
    // Nobody connected: the stream path already reports that in its own words.
    if (targets.length === 0) return STREAMED;
    return { use: true, ringtoneId: copy.ringtoneId, targets, offline };
  } catch (err) {
    return { use: false, note: `stored playback not used: ${errorDetail(err)}` };
  }
}

export type StoredAnswer = "accepted" | "refused" | "uncertain";

export interface StoredPlay {
  speakerId: string;
  answer: StoredAnswer;
  /** How many times this speaker was asked: 1, or 2 after a definite refusal. */
  tries: number;
  detail: string;
  /** How long the answer that counted took to arrive. */
  answerMs?: number;
  /** For a speaker asked twice: how long after the others its second try went out. */
  lateMs?: number;
}

/**
 * Reads Protect's answer to one play command.
 *  - 2xx: the speaker itself said yes.
 *  - a prompt failure from Protect: the speaker (or Protect) said no — nothing
 *    is playing.
 *  - a failure that took seconds: Protect gave up waiting, and the speaker may
 *    have started. Never treated as a refusal.
 *  - 502/503/504: the answer came from the gateway in front of Protect, which
 *    cannot say what Protect did with the command. Not a refusal either.
 */
export function classifyAnswer(status: number, ms: number): StoredAnswer {
  if (status >= 200 && status < 300) return "accepted";
  if (status === 502 || status === 503 || status === 504) return "uncertain";
  if (status >= 500 && ms >= SLOW_ANSWER_MS) return "uncertain";
  return "refused";
}

async function ask(adapter: ProtectAdapter, speakerId: string, ringtoneId: string): Promise<Omit<StoredPlay, "tries">> {
  const t0 = performance.now();
  try {
    const r = await adapter.playStoredAudio(speakerId, ringtoneId);
    const took = r.ms >= 1000 ? ` after ${(r.ms / 1000).toFixed(1)}s` : "";
    return { speakerId, answer: classifyAnswer(r.status, r.ms), detail: `HTTP ${r.status}${took}`, answerMs: r.ms };
  } catch (err) {
    // Only a failure to connect proves nothing was sent. A timeout or a
    // dropped connection leaves the command possibly delivered.
    const timedOut = (err as { name?: unknown } | null)?.name === "TimeoutError";
    return {
      speakerId,
      answer: isPreTransmission(err) ? "refused" : "uncertain",
      detail: timedOut ? `no answer after ${STORED_PLAY_TIMEOUT_MS / 1000}s` : errorDetail(err),
      answerMs: performance.now() - t0,
    };
  }
}

/**
 * Tells every target speaker to play its stored copy, all at once.
 *
 * A speaker that definitely refused is asked once more after a short wait —
 * and only that speaker, and only if Protect still has it connected and
 * holding the sound. A speaker that accepted, or gave no clear answer, is
 * never asked again: that is how a room gets two bells.
 *
 * There is no second try at all when any answer was unclear (once anything is
 * in doubt, nothing is repeated), or when the first answers took seconds to
 * arrive — a second try then would ring one room long after the rest.
 */
export async function playStored(
  adapter: ProtectAdapter,
  ringtoneId: string,
  targets: string[],
  retryDelayMs = RETRY_DELAY_MS,
): Promise<StoredPlay[]> {
  const t0 = performance.now();
  const plays: StoredPlay[] = (await Promise.all(targets.map((id) => ask(adapter, id, ringtoneId)))).map((p) => ({
    ...p,
    tries: 1,
  }));
  const refused = plays.filter((p) => p.answer === "refused");
  if (refused.length === 0) return plays;
  if (plays.some((p) => p.answer === "uncertain")) return plays;
  if (plays.some((p) => (p.answerMs ?? 0) >= SLOW_ANSWER_MS)) return plays;

  await sleep(retryDelayMs);
  let ready = new Set<string>();
  try {
    ready = new Set(
      (await within(adapter.listPrivateSpeakers(), BELL_TIME_READ_MS))
        .filter((s) => s.state === "CONNECTED" && audioListOf(s).includes(ringtoneId))
        .map((s) => s.id),
    );
  } catch {
    // Cannot confirm the speakers are still there: leave the refusals as they are.
  }
  const again = refused.filter((p) => ready.has(p.speakerId));
  const sentAt = performance.now() - t0;
  const second = await Promise.all(again.map((p) => ask(adapter, p.speakerId, ringtoneId)));
  for (const s of second) {
    const p = plays.find((x) => x.speakerId === s.speakerId)!;
    p.answer = s.answer;
    p.detail = s.detail;
    p.answerMs = s.answerMs;
    p.tries = 2;
    // When its answer arrived, measured from when the others were asked.
    p.lateMs = sentAt + (s.answerMs ?? 0);
  }
  return plays;
}

export interface StoredSummary {
  /** FALLBACK: no speaker rang and none may have — streaming it is safe. */
  status: "SUCCESS" | "PARTIAL" | "DELIVERY_UNCERTAIN" | "FALLBACK";
  message: string;
  /** A speaker is, or may be, playing — the speakers must stay claimed. */
  sounding: boolean;
}

/** Turns the speakers' answers into the run's status and its Activity line. */
export function summarizeStored(plays: StoredPlay[], offline: string[]): StoredSummary {
  const names = speakerNames([...plays.map((p) => p.speakerId), ...offline]);
  const name = (id: string) => names.get(id) ?? id;
  const total = plays.length + offline.length;
  const accepted = plays.filter((p) => p.answer === "accepted");
  const refused = plays.filter((p) => p.answer === "refused");
  const uncertain = plays.filter((p) => p.answer === "uncertain");
  const refusal = (p: StoredPlay) => `refused its stored copy${p.tries > 1 ? " twice" : ""}: ${p.detail}`;

  if (accepted.length === 0 && uncertain.length === 0) {
    const twice = refused.every((p) => p.tries > 1);
    return {
      status: "FALLBACK",
      message: `every speaker refused its stored copy${twice ? " twice" : ""} (${refused[0]?.detail ?? "no answer"})`,
      sounding: false,
    };
  }

  // Speakers that rang, but not with the rest: worth a line, since the
  // rooms will have heard it.
  const late = accepted.flatMap((p) => {
    if (p.tries > 1) {
      return [`${name(p.speakerId)} accepted on the second try, ${((p.lateMs ?? 0) / 1000).toFixed(1)}s after the others`];
    }
    if ((p.answerMs ?? 0) >= LATE_ANSWER_MS) {
      return [`${name(p.speakerId)} took ${((p.answerMs ?? 0) / 1000).toFixed(1)}s to answer`];
    }
    return [];
  });
  const missed = [
    ...refused.map((p) => `${name(p.speakerId)} (${refusal(p)})`),
    ...offline.map((id) => `${name(id)} (Protect reports it disconnected)`),
  ];
  const count = `${accepted.length} of ${total} speakers accepted`;

  if (uncertain.length > 0) {
    const who = uncertain.map((p) => `${name(p.speakerId)} (${p.detail})`).join(", ");
    return {
      status: "DELIVERY_UNCERTAIN",
      message:
        `no clear answer from ${who} — it may or may not have rung there, so it was not repeated` +
        ` — played from the speakers' own storage, ${count}` +
        (missed.length > 0 ? ` — missed: ${missed.join(", ")}` : "") +
        (late.length > 0 ? ` — ${late.join(", ")}` : ""),
      sounding: true,
    };
  }
  if (missed.length > 0) {
    return {
      status: "PARTIAL",
      message:
        `${missed.length} of ${total} speakers missed it: ${missed.join(", ")}` +
        ` — played from the speakers' own storage, ${count}` +
        (late.length > 0 ? ` — ${late.join(", ")}` : ""),
      sounding: true,
    };
  }
  return {
    status: "SUCCESS",
    message:
      `played from the speakers' own storage — ${total === 1 ? "the speaker accepted" : `all ${total} speakers accepted`}` +
      (late.length > 0 ? ` — ${late.join(", ")}` : ""),
    sounding: true,
  };
}
