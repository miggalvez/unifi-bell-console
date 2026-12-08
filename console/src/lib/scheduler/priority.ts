import { eq } from "drizzle-orm";
import { db, schema } from "@/lib/db/client";
import { getSystemState } from "@/lib/state";

// The database owns repeating alerts. A Play once emergency temporarily takes
// the worker's sender, without clearing the operator's repeating alert. Stop
// or a newer repeat supersedes it. Only the latest owner may release the lock.
export function alertKey(s = getSystemState(), now = Date.now()): string | null {
  return s.alertCueId !== null && (s.alertUntil ?? 0) > now
    ? `${s.alertCueId}/${s.alertStartedAt}` : null;
}

let once: { id: number; key: string | null } | null = null;
let revision = 0;

export function beginOnce(id: number) {
  once = { id, key: alertKey() };
  revision++;
}
export function endOnce(id: number) {
  if (once?.id === id) once = null;
}
export function onceActive(key = alertKey()) {
  return once !== null && once.key === key;
}
export function emergencyPending() {
  const key = alertKey();
  return key !== null || onceActive(key);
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
