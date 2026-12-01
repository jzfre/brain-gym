import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const deps = vi.hoisted(() => ({
  claim: vi.fn(),
  fail: vi.fn(),
  renew: vi.fn(),
  process: vi.fn()
}));
vi.mock("@/lib/jobs/store", () => ({
  claimJob: deps.claim,
  failJob: deps.fail,
  renewLease: deps.renew,
  LeaseLostError: class LeaseLostError extends Error {}
}));
vi.mock("@/lib/jobs/handlers", () => ({ processJob: deps.process }));
import { jobContext } from "@/lib/jobs/context";
import { startWorker } from "@/lib/jobs/worker";

const state = globalThis as typeof globalThis & {
  brainGymWorker?: { timer: ReturnType<typeof setInterval> };
  brainGymWorkerDisabledLogged?: boolean;
};
const job = { id: "job-1", kind: "EVALUATION", leaseToken: "token", checkpoint: null };
const outage = () =>
  new Prisma.PrismaClientKnownRequestError("connection lost", {
    code: "P1017",
    clientVersion: "test"
  });
function stopWorker() {
  if (state.brainGymWorker) clearInterval(state.brainGymWorker.timer);
  delete state.brainGymWorker;
  delete state.brainGymWorkerDisabledLogged;
}
// Holds the job open and exposes the signal that cancels its model call.
function runningJob(): { signal: () => AbortSignal } {
  let signal: AbortSignal | undefined;
  deps.process.mockImplementation(() => {
    signal = jobContext.getStore()!.signal;
    return new Promise(() => {});
  });
  return { signal: () => signal! };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  stopWorker();
  process.env.JOB_WORKER = "1";
  process.env.JOB_LEASE_MS = "60000";
  deps.claim.mockResolvedValueOnce(job).mockResolvedValue(null);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  stopWorker();
  delete process.env.JOB_WORKER;
  delete process.env.JOB_LEASE_MS;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("background worker", () => {
  it("does not claim jobs when JOB_WORKER is off", async () => {
    process.env.JOB_WORKER = "0";
    startWorker();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(deps.claim).not.toHaveBeenCalled();
  });

  it("runs by default only in a production server", async () => {
    delete process.env.JOB_WORKER;
    startWorker();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(deps.claim).not.toHaveBeenCalled();
    vi.stubEnv("NODE_ENV", "production");
    try {
      startWorker();
      await vi.advanceTimersByTimeAsync(0);
      expect(deps.claim).toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects an unrecognised JOB_WORKER value", () => {
    process.env.JOB_WORKER = "maybe";
    expect(() => startWorker()).toThrow(/JOB_WORKER/);
  });

  it("fails a job whose handler rejected with an application error", async () => {
    deps.process.mockRejectedValue(new Error("invalid evaluation"));
    startWorker();
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.fail).toHaveBeenCalledWith("job-1", "token", expect.any(String));
  });

  it("leaves a job for lease recovery after a temporary database error", async () => {
    deps.process.mockRejectedValue(outage());
    startWorker();
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.process).toHaveBeenCalledOnce();
    expect(deps.fail).not.toHaveBeenCalled();
  });

  it("keeps the model call running through failed renewals while the lease is valid", async () => {
    const running = runningJob();
    deps.renew.mockRejectedValue(outage());
    startWorker();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(deps.renew).toHaveBeenCalledOnce();
    expect(running.signal().aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(running.signal().aborted).toBe(false);
    // No renewal succeeded before the lease ran out: ownership is now uncertain.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(running.signal().aborted).toBe(true);
    expect(deps.fail).not.toHaveBeenCalled();
  });

  it("extends its lease estimate when a later renewal succeeds", async () => {
    const running = runningJob();
    deps.renew.mockRejectedValueOnce(outage()).mockResolvedValue(true);
    startWorker();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(deps.renew.mock.calls.length).toBeGreaterThan(5);
    expect(running.signal().aborted).toBe(false);
  });

  it("stops the model call at once when the lease was taken over", async () => {
    const running = runningJob();
    deps.renew.mockResolvedValue(false);
    startWorker();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(running.signal().aborted).toBe(true);
  });
});
