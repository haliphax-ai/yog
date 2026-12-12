/**
 * The detach policy + manual-detach operator (yog#91/#102), extracted from
 * the manager (same shape as `abort.ts`/`prune.ts`/`wake-operator.ts`):
 * free functions over the manager's collections, because the policy's
 * threshold race and the `yog bg` command mutate the same maps the settle
 * loop reads.
 */
import {
  setToolDetachPolicy,
  type DetachCall,
  type DetachVerdict,
  type ToolDetachPolicy,
} from "../../toolkit/index.ts";
import { newSessionId } from "../../state/index.ts";
import { snapRung } from "./ladder.ts";
import type {
  BackgroundJob,
  DetachRequest,
  JobManagerDeps,
  JobManagerOptions,
  JobSessionState,
  JobTermReason,
  SchedulerLike,
  WorkerPoolLike,
} from "./types.ts";

/** One in-flight detachable call (see {@link armInFlight}). */
export interface InFlightEntry {
  call: DetachCall;
  timer?: { readonly active: boolean; readonly dueAt: number };
  jobId?: string;
}

/** Everything the detach operator touches (the manager's own state). */
export interface DetachContext {
  readonly jobs: Map<string, BackgroundJob>;
  readonly sessions: Map<string, JobSessionState>;
  readonly inFlight: Map<string, InFlightEntry>;
  readonly opts: JobManagerOptions;
  readonly deps: Pick<JobManagerDeps, "modelFor">;
  readonly sched: SchedulerLike;
  readonly poolView: WorkerPoolLike;
  /** Get-or-create the session state (the manager owns the map). */
  session(sessionId: string): JobSessionState;
  /** Register the job row + slot + timers (the manager's seam). */
  register(job: BackgroundJob, st: JobSessionState): void;
  /** Retain the call's result promise as the job's eventual outcome. */
  retainResult(jobId: string, result: Promise<import("../../toolkit/index.ts").ToolResult>): void;
}

/** Record an in-flight call (policy `onArm`): timer + settle cleanup. */
function armInFlight(ctx: DetachContext, call: DetachCall): void {
  const sessionId = call.sessionId;
  if (sessionId === undefined) return;
  const entry: InFlightEntry = { call };
  entry.timer = ctx.sched.after(ctx.opts.detachMs, () => {
    // The threshold fires now (the registry's own timer); after the
    // verdict the entry is no longer a manual-detach candidate, and the
    // resolver handle must not outlive it.
    if (ctx.inFlight.get(sessionId) === entry) ctx.inFlight.delete(sessionId);
    entry.call.onManualResolve = undefined;
  });
  // Settled without detaching (a fast call that beat the threshold never
  // consults the policy, but its entry must not linger either).
  void call.result
    .catch(() => undefined)
    .then(() => {
      if (ctx.inFlight.get(sessionId) === entry) {
        if (entry.timer !== undefined) ctx.sched.cancel(entry.timer);
        entry.call.onManualResolve = undefined;
        ctx.inFlight.delete(sessionId);
      }
    });
  ctx.inFlight.set(sessionId, entry);
}

/**
 * The policy the registry consults at every threshold. Free slot →
 * register + rekey + stamp pid + arm timers and answer `detach`; slots
 * full → terminate (bash: session-keyed kill; generic: abandon).
 * `onArm` records every in-flight call so `yog bg` (yog#102) can detach
 * it ahead of the timer.
 */
export function detachPolicy(ctx: DetachContext): ToolDetachPolicy {
  return {
    thresholdMs: ctx.opts.detachMs,
    onArm: (call: DetachCall) => armInFlight(ctx, call),
    onThreshold: (call: DetachCall) => thresholdVerdict(ctx, call),
  };
}

/**
 * The policy verdict at every threshold. Free slot → register + rekey +
 * stamp pid + arm timers and answer `detach`; slots full → terminate
 * (bash: session-keyed kill; generic: abandon).
 */
async function thresholdVerdict(ctx: DetachContext, call: DetachCall): Promise<DetachVerdict> {
  const sessionId = call.sessionId;
  if (sessionId === undefined) {
    // Non-session callers (the CLI path): nothing manages them.
    return { kind: "terminate", reason: "background jobs are session-scoped" };
  }
  // A manual `yog bg` may have detached this very call ahead of the
  // timer (yog#102): answer the SAME jobId — the engine await resolves
  // with the row the agent already saw, and no phantom second job is
  // registered over the shared result promise.
  const manual = ctx.inFlight.get(sessionId);
  if (manual !== undefined && manual.jobId !== undefined) {
    return { kind: "detach", jobId: manual.jobId };
  }
  const st = ctx.session(sessionId);
  // Capacity = live + undelivered pendings (both hold the job's result
  // in memory and both are owed a wake): a slot frees at settle, but the
  // job stays under the cap until DELIVERED — or a busy session piles
  // pendings past its slots and floods the next wake turn.
  const verdict = capacityVerdict(ctx, sessionId, "terminate");
  if (verdict !== undefined) return await verdict;
  return await detachVerdict(ctx, call, sessionId, st);
}

/**
 * The capacity check both detach paths share (yog#102): full per-session
 * slots or the daemon-wide ceiling → a verdict of `mode`. The threshold
 * race TERMINATES the call (the model gets an error row now); a manual
 * `yog bg` REFUSES — the caller's shell call keeps running in the
 * foreground. Returns undefined when a slot is free.
 */
export function capacityVerdict(
  ctx: DetachContext,
  sessionId: string,
  mode: "terminate" | "refuse",
): Promise<DetachVerdict> | undefined {
  const st = ctx.session(sessionId);
  const reason =
    st.running + st.pending.length >= ctx.opts.maxJobsPerSession
      ? "no free background-job slot"
      : totalUnsettled(ctx) >= ctx.opts.maxJobsTotal
        ? "max concurrent jobs"
        : undefined;
  if (reason === undefined) return undefined;
  return mode === "terminate"
    ? terminateVerdict(ctx, sessionId, reason)
    : Promise.resolve({ kind: "refuse", reason });
}

/** No free capacity: kill the call via the session key (bash) / abandon. */
async function terminateVerdict(
  ctx: DetachContext,
  sessionId: string,
  reason: JobTermReason,
): Promise<DetachVerdict> {
  await ctx.poolView?.abortRun(sessionId).catch(() => false);
  return { kind: "terminate", reason };
}

/** The daemon-wide count of unsettled jobs (running + undelivered). */
function totalUnsettled(ctx: DetachContext): number {
  let total = 0;
  for (const st of ctx.sessions.values()) total += st.running + st.pending.length;
  return total;
}

/** Free slot: register the job, hand over the result, arm the timers. */
async function detachVerdict(
  ctx: DetachContext,
  call: DetachCall,
  sessionId: string,
  st: JobSessionState,
): Promise<DetachVerdict> {
  const job: BackgroundJob = {
    id: `bg_${newSessionId()}`,
    sessionId,
    tool: call.tool,
    argsJson: call.argsJson,
    // The call's TRUE wall-clock start (stamped by the registry when
    // the tool run began, and carried on DetachCall): elapsed/duration
    // is TOTAL runtime — threshold-to-settle is only the background tail.
    startedAt: call.startedAt,
    state: "running",
  };
  ctx.register(job, st);
  ctx.retainResult(job.id, call.result);
  return { kind: "detach", jobId: job.id };
}

/**
 * Fire-on-demand detach (yog#102): the `yog bg` agent-CLI command
 * detaches the CALLER'S live run immediately instead of waiting for the
 * threshold. Guards, in order:
 *
 * - unknown session → refuse (nothing to detach);
 * - no live run under the session key → refuse (the caller's call is
 *   not foreground work this daemon tracks — a detached tail, an
 *   already-settled call, or a stray shell);
 * - pgid mismatch → refuse (a stale caller: a newer call replaced the
 *   run under the key, or the "caller" is not the wrapper child — e.g.
 *   a `setsid` impostor; the daemon-side truth is `runPid(sessionKey)`).
 * - capacity full → refuse (NOT terminate: the caller's own shell call
 *   must survive — it is the work in question).
 *
 * The detach itself is the ordinary register path (the manager's
 * `register` rekeys the live run under `bg:<jobId>` — an ordinary
 * detached job), plus the `--wake` rung seed: the session rung snaps to
 * the requested delay so the first fire lands there, then advances
 * toward the ceiling.
 */
export async function detachNow(
  ctx: DetachContext,
  armLadder: (sessionId: string) => void,
  cancelLadder: (sessionId: string) => void,
  req: DetachRequest,
): Promise<DetachVerdict> {
  const { sessionId, callerPgid, wakeMs } = req;
  if (callerPgid !== undefined) {
    const live = ctx.poolView.runPid?.(`${sessionId}`);
    const ids = live === undefined ? undefined : await live.catch(() => undefined);
    // A null/mismatched pgid means the run under the session key is not
    // the caller: newer call, detached tail (rekeyed to bg:), or no run.
    if (ids === undefined || ids.pgid === null || ids.pgid !== callerPgid) {
      return { kind: "refuse", reason: "no live foreground run for this session (stale caller)" };
    }
  }
  const st = ctx.session(sessionId);
  const refused = capacityVerdict(ctx, sessionId, "refuse");
  if (refused !== undefined) return await refused;
  // The call to detach is the LIVE one the registry armed (tool, args,
  // startedAt, and the retained result promise) — the CLI handler cannot
  // see any of it. An absent entry means nothing detachable is running
  // for this session (already settled, a detached tail, or no call).
  const manual = ctx.inFlight.get(sessionId);
  if (manual === undefined) {
    return {
      kind: "refuse",
      reason: "no live foreground run for this session (already settled or detached)",
    };
  }
  const verdict = await detachVerdict(ctx, manual.call, sessionId, st);
  // The manual detach took over the in-flight entry: cancel its
  // threshold timer and stamp the jobId so the LATER threshold fire
  // (the registry's own timer) re-answers the same id (idempotent).
  if (verdict.kind === "detach") {
    if (manual.timer !== undefined) ctx.sched.cancel(manual.timer);
    manual.jobId = verdict.jobId;
    // Fire the resolver the registry stashed (yog#102): the manual
    // `yog bg` detaches NOW, resolving the engine's await immediately.
    manual.call.onManualResolve?.(verdict);
  } else {
    // Refusal: drop the resolver handle so a stale callback cannot
    // pre-empt a later, unrelated threshold race.
    manual.call.onManualResolve = undefined;
  }
  if (verdict.kind === "detach" && wakeMs !== undefined) {
    // Seed the ladder at the snapped rung: cancel the rung-0 timer the
    // register armed, set the rung, and re-arm — the first fire lands at
    // the requested delay, then advances toward the ceiling (a826ac8).
    cancelLadder(sessionId);
    st.rung = snapRung(ctx.opts.wakeLadderMs, wakeMs);
    armLadder(sessionId);
  }
  return verdict;
}
