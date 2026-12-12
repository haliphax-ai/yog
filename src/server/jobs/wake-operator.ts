/**
 * Wake-ladder operation (yog#91/#101), extracted from the manager (same
 * shape as `abort.ts`/`prune.ts`): free functions over the manager's
 * collections, because the ladder mutates the same maps the delivery loop
 * and the prune sweep read.
 */
import type { BackgroundJob, JobManagerDeps, JobManagerOptions, JobSessionState } from "./types.ts";
import type { OrchestratorLike } from "./adapters.ts";
import { liveWorkNotice, buildWakePrompt } from "./wake.ts";
import {
  advanceRung,
  collectPending,
  queueCleared,
  rungDelayMs,
  sliceToWakeCap,
} from "./ladder.ts";

/** Everything the wake operator touches (the manager's own state). */
export interface WakeContext {
  readonly jobs: Map<string, BackgroundJob>;
  readonly sessions: Map<string, JobSessionState>;
  readonly idleSubs: Map<string, () => void>;
  readonly opts: JobManagerOptions;
  readonly deps: Pick<JobManagerDeps, "modelFor">;
  readonly orch: OrchestratorLike | undefined;
  readonly sched: {
    after(ms: number, fn: () => void): { readonly active: boolean; readonly dueAt: number };
    cancel(handle: unknown): void;
    now(): number;
  };
  /** Get-or-create the session state (the manager owns the map). */
  session(sessionId: string): JobSessionState;
}

/** Subscribe the tail-settles delivery (one live subscription/session). */
export function subscribeIdle(ctx: WakeContext, sessionId: string): void {
  if (ctx.idleSubs.has(sessionId)) return;
  const orch = ctx.orch;
  if (orch?.onIdle === undefined) return;
  const unsub = orch.onIdle(sessionId, () => {
    ctx.idleSubs.delete(sessionId);
    void maybeDeliver(ctx, sessionId);
  });
  ctx.idleSubs.set(sessionId, unsub);
}

/**
 * Deliver pending jobs when the session is idle: one wake turn, one
 * shared prompt, capped at `maxJobsPerWake` jobs (the overflow stays
 * pending and rides the next wake). Busy sessions keep their pending
 * set (rides the next wake or the tail-settles callback).
 */
export async function maybeDeliver(ctx: WakeContext, sessionId: string): Promise<void> {
  const st = ctx.session(sessionId);
  const orch = ctx.orch;
  if (st.pending.length === 0 || orch === undefined) return;
  if (orch.isBusy?.(sessionId) === true) return;
  const jobs = collectPending((id) => ctx.jobs.get(id), st.pending);
  if (jobs.length === 0) return;
  // Context-window guard: cap the BATCH of jobs a wake turn delivers.
  // Each job carries its already-truncated streams (up to ~50k serialized
  // chars), so an unbounded batch multiplies that budget: 203 detached
  // jobs once produced a 3.2 MB prompt (turn 635, session fe74e3b7) and a
  // guaranteed 400 from the provider. The cap slices BEFORE the prompt
  // is built (the header must count the delivered slice, not the queue);
  // the overflow stays pending and rides the next wake turn.
  const slice = sliceToWakeCap(jobs, st.pending, ctx.opts.maxJobsPerWake);
  st.pending = slice.pending;
  const deliverable = slice.delivered;
  const prompt = buildWakePrompt(deliverable, ctx.opts.toolOutputLimit);
  if (prompt === undefined) return;
  for (const job of deliverable) job.delivered = true;
  // Rung resets only when the queue clears; otherwise the rung holds.
  if (queueCleared([...ctx.jobs.values()], sessionId)) resetRung(ctx, sessionId);
  await runWakeTurn(ctx, sessionId, orch, prompt);
  // A deferred overflow rides the same hot-loop guard: the ladder timer
  // re-arms at the current rung and delivers the next slice.
  armLadder(ctx, sessionId);
}

/** Reset the rung to 0 and drop the ladder timer (queue cleared). */
function resetRung(ctx: WakeContext, sessionId: string): void {
  ctx.session(sessionId).rung = 0;
  cancelLadder(ctx, sessionId);
}

/** Cancel the session's ladder timer, if one is armed. */
function cancelLadder(ctx: WakeContext, sessionId: string): void {
  const st = ctx.session(sessionId);
  if (st.ladderTimer === undefined) return;
  ctx.sched.cancel(st.ladderTimer);
  st.ladderTimer = undefined;
}

/** Fire one wake turn (ordinary turn: own row, events, SSE, revive). */
async function runWakeTurn(
  ctx: WakeContext,
  sessionId: string,
  orch: OrchestratorLike,
  prompt: string,
): Promise<void> {
  const lookedUp = await ctx.deps.modelFor?.(sessionId);
  const model = lookedUp ?? ctx.opts.modelId;
  // The `wake` marker rides the turn row: the transcript summary carries
  // it (turnSummaryRow), so a client can style the wake prompt row as
  // harness-internal instead of user-typed.
  const handle = orch.runTurn(sessionId, { prompt, model, revive: true, wake: true });
  void handle.promise.catch(() => undefined);
}

/** Arm the ladder timer at the current rung (never two at once). */
function armLadder(ctx: WakeContext, sessionId: string): void {
  const st = ctx.session(sessionId);
  if (st.ladderTimer !== undefined || queueCleared([...ctx.jobs.values()], sessionId)) return;
  const ms = rungDelayMs(ctx.opts.wakeLadderMs, st.rung);
  st.ladderTimer = ctx.sched.after(ms, () => {
    st.ladderTimer = undefined;
    onWake(ctx, sessionId);
  });
}

/**
 * A wake fired — every fire carries content (yog#101):
 *
 * - a fire over LIVE work (a running job, the session idle, nothing
 *   settled) WAKES the model: a real `revive: true` turn carrying the
 *   one-line running notice (id, tool, elapsed, the `yog jobs <id>`
 *   pointer), so the model decides — kill the job, do side work, or
 *   keep waiting. A busy session is already awake: no notice turn (the
 *   settle/idle path covers delivery); a fire with settled pendings
 *   delivers them instead (one wake per fire, never two);
 * - nothing settled (no pendings): the rung ADVANCES over live work —
 *   the graduation cb9afe0 froze. Fires carry content now, so the
 *   sleep-300 bug (no-op fires burning rungs) is gone: 10s → … → the
 *   ceiling rung, which repeats — live work re-wakes, it never ages
 *   out (#85: the ladder tops out and keeps waking at the ceiling).
 * - nothing settled AND nothing running: the queue cleared, no wake is
 *   owed — the fire advances the rung and re-arms.
 */
export function onWake(ctx: WakeContext, sessionId: string): void {
  const orch = ctx.orch;
  const st = ctx.session(sessionId);
  const live = [...ctx.jobs.values()].filter(
    (j) => j.sessionId === sessionId && j.state === "running" && !j.delivered,
  );
  if (
    live.length > 0 &&
    st.pending.length === 0 &&
    orch !== undefined &&
    orch.isBusy?.(sessionId) !== true
  ) {
    // Live work: the fire IS the wake — one-line notice, revive turn.
    void runWakeTurn(ctx, sessionId, orch, liveWorkNotice(live, ctx.sched.now()));
  }
  if (st.pending.length === 0) {
    // Nothing settled since the last wake: advance toward the ceiling
    // (over live work too — the fire just woke the model about it).
    st.rung = advanceRung(ctx.opts.wakeLadderMs, st.rung);
  }
  void maybeDeliver(ctx, sessionId);
  // Keep waking at the (advanced) rung while jobs are live — a hung job
  // occupies its slot and the ladder tops out at the ceiling.
  armLadder(ctx, sessionId);
}

/** Exposed for the manager's cancel-all path. */
export { cancelLadder as cancelSessionLadder, armLadder as armSessionLadder };
