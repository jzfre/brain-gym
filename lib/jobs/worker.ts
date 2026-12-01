import { randomUUID } from "node:crypto";
import { claimJob, failJob, renewLease, LeaseLostError } from "./store";
import { processJob } from "./handlers";
import { jobContext } from "./context";
import { isTransientDatabaseError } from "@/lib/db/retry";

// Any Node server pointed at the database would otherwise start claiming its
// jobs and run them with its own code. `pnpm dev` normally shares its database
// with the deployed container, so only a production server runs jobs unless
// told otherwise: JOB_WORKER=1 turns the worker on, JOB_WORKER=0 turns it off.
function workerEnabled(): boolean {
  const setting = (process.env.JOB_WORKER ?? "").trim().toLowerCase();
  if (["1", "true", "on"].includes(setting)) return true;
  if (["0", "false", "off"].includes(setting)) return false;
  if (setting) throw new Error("JOB_WORKER must be 1 or 0");
  return process.env.NODE_ENV === "production";
}

function interval(name: string, fallback: number, minimum: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < minimum || value > 300_000) {
    throw new Error(`${name} must be an integer between ${minimum} and 300000`);
  }
  return value;
}

type Worker = { tick: () => Promise<void>; timer: ReturnType<typeof setInterval> };
const globalWorker = globalThis as typeof globalThis & {
  brainGymWorker?: Worker;
  brainGymWorkerDisabledLogged?: boolean;
};

// Starts with the Node server, not with a user request. Persisted leases make
// claims safe even if another server process is polling the same database.
export function startWorker(): void {
  if (globalWorker.brainGymWorker || process.env.NEXT_PHASE === "phase-production-build") return;
  if (!workerEnabled()) {
    if (!globalWorker.brainGymWorkerDisabledLogged) {
      globalWorker.brainGymWorkerDisabledLogged = true;
      console.warn(
        "[worker] This process will not run queued jobs" +
          (process.env.JOB_WORKER
            ? " (JOB_WORKER is off)."
            : "; outside production the worker is off by default. Set JOB_WORKER=1 to run " +
              "generation and evaluation jobs here.")
      );
    }
    return;
  }
  const leaseMs = interval("JOB_LEASE_MS", 60_000, 1000);
  const pollMs = interval("JOB_POLL_MS", 1000, 100);
  const running = new Set<string>();
  let polling = false;
  async function tick() {
    if (polling) return;
    polling = true;
    try {
      while (running.size < 4) {
        const claimStartedAt = Date.now();
        const job = await claimJob({ leaseMs });
        if (!job) break;
        const token = job.leaseToken!;
        const localId = randomUUID();
        running.add(localId);
        const controller = new AbortController();
        let renewing = false;
        const heartbeatMs = Math.floor(leaseMs / 3);
        // Local lower bound of the lease expiry, measured from before the
        // request that granted it, so it never overestimates the database's.
        let leaseValidUntil = claimStartedAt + leaseMs;
        const heartbeat = setInterval(async () => {
          if (renewing) return;
          renewing = true;
          const renewStartedAt = Date.now();
          try {
            if (await renewLease(job.id, token, { leaseMs })) {
              leaseValidUntil = renewStartedAt + leaseMs;
            } else {
              controller.abort(new LeaseLostError(job.id));
            }
          } catch (error) {
            // A failed renewal does not end the lease. Keep the paid model call
            // running while another renewal can still succeed; stop only when
            // ownership is about to become uncertain. A new lease owner then
            // recovers the persisted checkpoint once the database is back.
            if (leaseValidUntil - Date.now() < heartbeatMs / 2) controller.abort(error);
            else
              console.warn(`[worker] lease renewal for job ${job.id} failed; will retry:`, error);
          } finally {
            renewing = false;
          }
        }, heartbeatMs);
        heartbeat.unref();
        const checkpoint = job.checkpoint as { modelStep?: number } | null;
        void jobContext
          .run(
            {
              id: job.id,
              leaseToken: token,
              nextStep: checkpoint?.modelStep ?? 0,
              signal: controller.signal
            },
            () => processJob(job)
          )
          .catch(async (error) => {
            if (error instanceof LeaseLostError || controller.signal.aborted) return;
            if (isTransientDatabaseError(error)) {
              // The database, not the job, failed. Leave the job RUNNING: once
              // this lease expires it is claimed again and resumes from its
              // checkpoint and stored model responses instead of failing.
              console.error(
                `[worker] ${job.kind} job ${job.id} hit a temporary database error; ` +
                  "it will resume after its lease expires:",
                error
              );
              return;
            }
            console.error(`[worker] ${job.kind} job ${job.id} failed:`, error);
            try {
              await failJob(job.id, token, "The exercise job failed. Please retry.");
            } catch (failure) {
              if (!(failure instanceof LeaseLostError))
                console.error("[worker] could not persist failure; lease will recover:", failure);
            }
          })
          .finally(() => {
            clearInterval(heartbeat);
            running.delete(localId);
          });
      }
    } catch (error) {
      console.error("[worker] polling failed; will retry:", error);
    } finally {
      polling = false;
    }
  }
  const timer = setInterval(() => {
    void tick();
  }, pollMs);
  timer.unref();
  globalWorker.brainGymWorker = { tick, timer };
  void tick();
}

export function wakeWorker(): void {
  startWorker();
  void globalWorker.brainGymWorker?.tick();
}
