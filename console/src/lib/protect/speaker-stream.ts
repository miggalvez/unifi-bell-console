import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db, schema, sqlite } from "@/lib/db/client";
import { getSetting, setSetting } from "@/lib/state";
import { SpeakerInUse } from "./errors";
import type { PrivateSession } from "./private";

// Protect's stop-stream command addresses a speaker, not a particular session.
// The web process and worker share these short-lived ownership records.
interface Owner { token: string; pendingUntil?: number }
const key = (id: string) => "rtcStreamOwner/" + id;
const matches = (id: string, owner: Owner) => and(
  eq(schema.settings.key, key(id)), eq(schema.settings.value, JSON.stringify(owner)),
);
const STOP_TIMEOUT_MS = 5_000;
// This membership check runs on the audio path; prepare the read only once.
const hasOwner = sqlite.prepare("SELECT 1 FROM settings WHERE key = ? AND value = ?");

async function stop(id: string, owner: Owner, session: PrivateSession) {
  const releasing = { ...owner, pendingUntil: Date.now() + STOP_TIMEOUT_MS + 1000 };
  const claimed = db.update(schema.settings).set({ value: JSON.stringify(releasing) })
    .where(matches(id, owner)).run().changes;
  if (!claimed) return;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error("speaker release timed out")), STOP_TIMEOUT_MS);
  try {
    await session.stopSpeakerStream(id, abort.signal);
    db.delete(schema.settings).where(matches(id, releasing)).run();
  } catch (err) {
    // No background retries: an old unscoped stop could silence a later cue.
    // Keep the short lease after an ambiguous answer, including a timeout.
    console.warn("Could not confirm Protect stream release for speaker", id, err);
  } finally {
    clearTimeout(timer);
  }
}

// Mark the new use before opening its transport. A stop already in flight
// must settle first. An abandoned stop lease expires if its process died.
async function take(id: string, session: PrivateSession, reserve?: () => void, assertCurrent?: () => void) {
  let previousToken: string | undefined;
  for (;;) {
    const previous = sqlite.transaction(() => {
      assertCurrent?.();
      const current = getSetting<Owner | null>(key(id), null);
      if (current && previousToken && current.token !== previousToken) {
        throw new SpeakerInUse("a newer delivery claimed the speaker");
      }
      if (current && (!current.pendingUntil || current.pendingUntil > Date.now())) return current;
      if (current) db.delete(schema.settings).where(matches(id, current)).run();
      reserve?.();
      return null;
    }).immediate();
    if (!previous) return;
    previousToken = previous.token;
    const deadline = previous.pendingUntil;
    if (deadline !== undefined) {
      await new Promise(resolve => setTimeout(resolve, Math.min(50, Math.max(1, deadline - Date.now()))));
    } else {
      // Retire the previous use before admitting an incompatible successor.
      await stop(id, previous, session);
    }
  }
}

export async function claimRtcStream(id: string, session: PrivateSession, assertCurrent: () => void) {
  const owner = { token: randomUUID() };
  const ownerKey = key(id);
  const ownerValue = JSON.stringify(owner);
  // The peer is connected. Reserve the room through its two-second channel
  // handshake; another process must not stop a stream that has yet to open.
  const opening = { ...owner, pendingUntil: 0 };
  await take(id, session, () => {
    opening.pendingUntil = Date.now() + 3_000;
    setSetting(key(id), opening);
  }, assertCurrent);
  return {
    active: () => !!hasOwner.get(ownerKey, ownerValue),
    opened: () => db.update(schema.settings).set({ value: ownerValue })
      .where(matches(id, opening)).run().changes === 1,
    abandon: () => db.delete(schema.settings).where(matches(id, opening)).run().changes === 1 ||
      db.delete(schema.settings).where(matches(id, owner)).run().changes === 1,
    release: () => stop(id, owner, session),
  };
}

export async function prepareOtherSpeakerUse(id: string, session: PrivateSession) {
  await take(id, session);
}
