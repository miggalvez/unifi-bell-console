import { eq } from "drizzle-orm";
import { db, schema } from "@/lib/db/client";
import { getSetting, getSystemState, setSetting, type SystemState } from "@/lib/state";

// The database owns repeating alerts. A Play once emergency temporarily takes
// the worker's sender, without clearing the operator's repeating alert. Stop
// or a newer repeat supersedes it. Only the latest owner may release the lock.
export function alertKey(s = getSystemState(), now = Date.now()): string | null {
  return s.alertCueId !== null && (s.alertUntil ?? 0) > now
    ? `${s.alertCueId}/${s.alertStartedAt}` : null;
}

// Identity survives the deadline until tickAlert finalizes the repeat. An
// explicit Stop clears the row, and a replacement gets a different identity.
function alertIdentity(s = getSystemState()) {
  return s.alertCueId === null ? null : `${s.alertCueId}/${s.alertStartedAt}`;
}

// The web process may own Play once while a returning worker clears the
// repeat. Keep the identity of the last timeout alongside that clear.
const lastExpiredRepeat = "rtcLastExpiredRepeat";
export function recordRepeatEnd(state: SystemState, expired: boolean) {
  setSetting(lastExpiredRepeat, expired ? alertIdentity(state) : null);
}

let once: { id: number; key: string | null; targets: Set<string> } | null = null;
let revision = 0;

export function beginOnce(id: number, targets: string[]) {
  once = { id, key: alertIdentity(), targets: new Set(targets) };
  revision++;
}
export function endOnce(id: number) {
  if (once?.id === id) once = null;
}
export function onceActive(key?: string | null) {
  if (!once) return false;
  const current = key === undefined ? alertIdentity() : key;
  return once.key === current ||
    (current === null && once.key !== null && once.key === getSetting<string | null>(lastExpiredRepeat, null));
}
export function incomingOnce(currentId?: number) {
  return once && once.id !== currentId && onceActive() ? once.targets : null;
}
export function emergencyPending() {
  const state = getSystemState();
  return alertKey(state) !== null || onceActive(alertIdentity(state));
}
export function deliveryInterrupted(id: number, emergency: boolean) {
  const initial = revision;
  return () => emergency
    ? once?.id !== id || !onceActive()
    : revision !== initial || emergencyPending();
}

// Keep the active Activity row useful while a different room continues for
// several minutes. Reporting failures must never tear down the audio loop.
export function reportStreamTrouble(runId: number) {
  const problems = new Map<string, string>();
  return (id: string, reason: string | null) => {
    try {
      const speaker = db.select().from(schema.speakers).where(eq(schema.speakers.id, id)).get();
      if (reason) problems.set(id, `${speaker?.name ?? id} (${reason})`);
      else problems.delete(id);
      db.update(schema.scheduledRuns).set({
        resultMessage: problems.size ? "Retrying " + [...problems.values()].join(", ") : null,
      }).where(eq(schema.scheduledRuns.id, runId)).run();
    } catch (err) {
      console.error("Could not update speaker status", err);
    }
  };
}
