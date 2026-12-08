import { and, eq, inArray, like, lt, or } from "drizzle-orm";
import { env } from "@/env";
import { db, schema } from "@/lib/db/client";
import { tickAlert } from "@/lib/alerts";
import { stopDrill } from "@/lib/drills";
import type { ProtectAdapter } from "@/lib/protect/adapter";
import { acceptManualRecordings, WORKER_PLAYING } from "./executor";
import { alertKey, onceActive } from "./priority";

export function recoverWorkerRecordings(startedAt: number) {
  // Only at worker startup. A replacement alert must never mark the live
  // stream it is taking over as a casualty of a worker restart.
  const runs = schema.scheduledRuns;
  db.update(runs).set({ status: "DELIVERY_UNCERTAIN", executedAt: startedAt,
    resultMessage: "the worker restarted during playback" })
    .where(and(inArray(runs.status, ["CLAIMED", "EXECUTING"]), lt(runs.createdAt, startedAt), or(
      eq(runs.resultMessage, WORKER_PLAYING),
      and(eq(runs.source, "EMERGENCY"), like(runs.cueName, "% (sounding continuously)")),
    ))).run();
}

// The ordinary scheduler can be awaiting a long recording. This short poll
// handles manual transfers and wakes a new or resuming alert independently.
// The ordinary tick still handles expiry, retries and worker restarts.
export function priorityPoll(adapter: ProtectAdapter) {
  let previous: string | null = null;
  const cancelDrill = () => stopDrill(null, "an emergency interrupted the drill");
  return () => {
    if (env.talkbackRtc) acceptManualRecordings(adapter, cancelDrill);
    const key = alertKey();
    const next = onceActive(key) ? null : key;
    if (next && next !== previous) {
      cancelDrill();
      void tickAlert(adapter).catch(err => console.error("[worker] priority alert", err));
    }
    previous = next;
  };
}
