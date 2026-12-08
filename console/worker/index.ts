/**
 * School Bell Console — scheduler worker.
 * Shares the SQLite DB with the Next.js web process.
 * Loops: claim (1s), health (30s), firmware/version (hourly), stored bell
 * copies (10 min), re-materialize (6h).
 */
import { count, lt } from "drizzle-orm";
import { db, schema } from "@/lib/db/client";
import { pruneExpiredSessions } from "@/lib/auth/session";
import { pollHealthOnce, pollFirmwareOnce } from "@/lib/health";
import { realAdapter } from "@/lib/protect/adapter";
import { claimNextDueRun } from "@/lib/scheduler/claim";
import { executeClaimedRun } from "@/lib/scheduler/executor";
import { materialize } from "@/lib/scheduler/materializer";
import { tickAlert } from "@/lib/alerts";
import { env } from "@/env";
import { priorityPoll, recoverWorkerRecordings } from "@/lib/scheduler/priority-poll";
import { tickDrill } from "@/lib/drills";
import { getSystemState, updateSystemState } from "@/lib/state";
import { reconcileFobAlarms } from "@/lib/fobs/provision";
import { syncStoredCopies } from "@/lib/stored-playback";

const CLAIM_INTERVAL_MS = 1_000;
const HEALTH_INTERVAL_MS = 30_000;
const FIRMWARE_INTERVAL_MS = 60 * 60_000;
const MATERIALIZE_INTERVAL_MS = 6 * 60 * 60_000;
const HEARTBEAT_INTERVAL_MS = 5_000;
const FOB_RECONCILE_INTERVAL_MS = 15_000;
/** Periodic drift heal even with no pending flag (alarm deleted on the NVR). */
const FOB_RECONCILE_MAX_AGE_MS = 15 * 60_000;
/** Space out retries after a failed pass so an unreachable NVR is not hammered. */
const FOB_RETRY_SPACING_MS = 60_000;
const STORED_SYNC_INTERVAL_MS = 10 * 60_000;
/** A pass that stepped aside for a bell or an alert comes back this soon. */
const STORED_SYNC_BUSY_RETRY_MS = 60_000;
/** The first pass waits for the first health poll, which records Protect's version. */
const STORED_SYNC_START_DELAY_MS = 20_000;

function log(msg: string): void {
  console.log(`[worker ${new Date().toISOString()}] ${msg}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const startedAt = Date.now();
  updateSystemState({ workerStartedAt: startedAt, workerHeartbeatAt: startedAt });
  const users = db.select({ n: count() }).from(schema.users).get();
  log(`started — db ready, ${users?.n ?? 0} user(s)`);

  // The heartbeat is a timer, not part of the claim loop: a delivery await can
  // hold that loop for the length of a recording (30s+), and the dashboard
  // must not read normal playback as "the scheduler is not checking in". The
  // beat answers "is the worker process alive", which a timer answers
  // truthfully even mid-delivery.
  setInterval(() => updateSystemState({ workerHeartbeatAt: Date.now() }), HEARTBEAT_INTERVAL_MS);

  const m = materialize();
  log(`materialized schedule through ${m.horizonEnd} (${m.inserted} runs)`);

  recoverWorkerRecordings(startedAt);
  if (env.talkbackRtc || env.talkbackRtcLoops) {
    const poll = priorityPoll(realAdapter);
    setInterval(() => {
      try { poll(); } catch (err) { console.error("[worker] priority playback", err); }
    }, 50);
  }

  // Claim loop — sequential; drains all due runs before sleeping. A repeating
  // emergency alert is checked on the same tick so it survives browser and
  // network loss: the loop lives here, not in anyone's page.
  (async () => {
    for (;;) {
      try {
        const alert = await tickAlert(realAdapter);
        if (alert === "played") log("emergency alert repeated");
        if (alert === "expired") log("emergency alert auto-stopped (time limit reached)");

        // After the alert tick, so a real alert started on this same tick
        // always wins and aborts a running drill.
        const drill = await tickDrill(realAdapter);
        if (drill === "played") log("drill step played");
        if (drill === "announced") log("drill announcement played");
        if (drill === "finished") log("drill sequence finished");
        if (drill === "aborted") log("drill sequence ABORTED — see Activity for the reason");

        let decision = claimNextDueRun();
        while (decision.kind !== "none") {
          if (decision.kind === "execute") {
            const outcome = await executeClaimedRun(realAdapter, decision.runId);
            log(`run ${decision.runId}: ${outcome.status}${outcome.message ? ` (${outcome.message})` : ""}`);
          } else {
            log(`run ${decision.runId}: ${decision.kind.toUpperCase()}`);
          }
          decision = claimNextDueRun();
        }
      } catch (err) {
        console.error("[worker] claim loop error:", err);
      }
      await sleep(CLAIM_INTERVAL_MS);
    }
  })();

  // Health loop — sequential with fixed delay so slow polls never overlap.
  (async () => {
    for (;;) {
      await pollHealthOnce(realAdapter);
      await sleep(HEALTH_INTERVAL_MS);
    }
  })().catch((err) => {
    console.error("[worker] health loop crashed:", err);
    process.exit(1);
  });

  (async () => {
    for (;;) {
      await pollFirmwareOnce(realAdapter);
      await sleep(FIRMWARE_INTERVAL_MS);
    }
  })().catch(() => {
    /* best-effort */
  });

  // Keychain-remote alarm reconcile — settings edits raise the flag for a
  // near-immediate pass; the age check heals NVR-side drift on its own.
  (async () => {
    for (;;) {
      try {
        const s = getSystemState();
        const now = Date.now();
        const lastAt = s.fobLastReconcileAt ?? 0;
        const due = s.fobReprovisionFlag
          ? s.fobLastReconcileError === null || now - lastAt >= FOB_RETRY_SPACING_MS
          : now - lastAt >= FOB_RECONCILE_MAX_AGE_MS;
        if (due) {
          const r = await reconcileFobAlarms(realAdapter);
          if (r.ran && (r.created > 0 || r.deleted > 0 || r.errors > 0)) {
            log(`fob reconcile: +${r.created} -${r.deleted} alarms, ${r.errors} error(s)`);
          }
        }
      } catch (err) {
        console.error("[worker] fob reconcile error:", err);
      }
      await sleep(FOB_RECONCILE_INTERVAL_MS);
    }
  })().catch(() => {
    /* best-effort */
  });

  // Stored bell copies — keeps each bell's sound in the speakers' own storage
  // (PROTECT_STORED_PLAYBACK). Never at bell time: a pass that finds the
  // speakers in use steps aside. Does nothing while the switch is off.
  (async () => {
    let lastReason: string | undefined;
    await sleep(STORED_SYNC_START_DELAY_MS);
    for (;;) {
      let wait = STORED_SYNC_INTERVAL_MS;
      try {
        const r = await syncStoredCopies(realAdapter);
        if (r.busy) wait = STORED_SYNC_BUSY_RETRY_MS;
        if (r.uploaded > 0 || r.removed > 0 || r.assigned > 0 || r.errors.length > 0) {
          log(
            `stored bell copies: ${r.uploaded} uploaded, ${r.removed} removed, ${r.assigned} speaker list(s) updated` +
              (r.busy ? ` — the rest waits: ${r.reason}` : "") +
              (r.errors.length > 0 ? ` — ${r.errors.join("; ")}` : ""),
          );
        }
        if (!r.busy) {
          // Why bells are being streamed, said once per reason, not every ten minutes.
          const reason = r.ran ? undefined : r.reason;
          if (reason && reason !== lastReason) log(`stored bell copies: bells are being streamed — ${reason}`);
          lastReason = reason;
        }
      } catch (err) {
        console.error("[worker] stored-copy sync error:", err);
      }
      await sleep(wait);
    }
  })().catch(() => {
    /* best-effort */
  });

  // Horizon top-up: materialize() is idempotent and cheap, so a simple
  // interval beats a fussy 03:05 cron — mutations re-materialize immediately
  // in the web process anyway.
  setInterval(() => {
    try {
      const r = materialize();
      log(`horizon top-up through ${r.horizonEnd} (${r.inserted} runs)`);
    } catch (err) {
      console.error("[worker] materialize error:", err);
    }
  }, MATERIALIZE_INTERVAL_MS);

  setInterval(() => pruneExpiredSessions(), 60 * 60_000);

  // Idempotent database housekeeping. Backups deliberately run in independent
  // systemd timers so restarting the scheduler cannot consume retention.
  const pruneHealthHistory = () => {
    try {
      db.delete(schema.healthChecks).where(lt(schema.healthChecks.at, Date.now() - 7 * 86_400_000)).run();
      log("expired health history pruned");
    } catch (err) {
      console.error("[worker] health-history prune error:", err);
    }
  };
  pruneHealthHistory();
  setInterval(pruneHealthHistory, 24 * 60 * 60_000);

  log("claim loop (1s) + health poller (30s) running");
}

main().catch((err) => {
  console.error("[worker] fatal:", err);
  process.exit(1);
});
