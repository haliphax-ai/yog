/**
 * JobManager — the background-jobs integration point (yog#91).
 *
 * The manager arms the toolkit's detach policy ({@link setToolDetachPolicy})
 * and owns everything after the threshold: per-session slots, the graduated
 * wake ladder, the per-job cap, and wake-turn delivery. Jobs are in-memory
 * only — the tool call does not survive a daemon restart, so neither do
 * jobs, timers, or rungs (completion forensics land in agentfs audit rows
 * via the injected recorder).
 *
 * Detach (the threshold race finds a free slot): the call's retained result
 * promise is registered as the job's eventual outcome, the live pool run is
 * rekeyed under `bg:<jobId>` (session-keyed aborts can never kill it), the
 * job's `pid` is stamped from the out-of-band pid query, a cap timer is
 * armed, and the wake ladder runs. The call resolves inline with the
 * synthetic `{backgroundJobId}` row, so the transcript never has a dangling
 * `tool_call_id`. No free slot → the call is terminated immediately (bash:
 * session-keyed kill; generic tools: abandoned) — error result, no job row.
 *
 * Wake ladder (`bgWakeLadderMs`): advance one rung when a wake fires with
 * nothing settled; hold at the current rung when jobs settled since the
 * last wake; reset to rung 0 only when the queue clears. Jobs that settle
 * while a turn is live are marked pending and ride the next wake, batched
 * into one shared prompt. A wake turn is an ordinary turn (`revive: true`,
 * so dormant sessions reopen): own row, events, SSE, rate-limit handling.
 *
 * Idle abort (`turn.abort` with no live turn) kills every job for the
 * session, wipes timers, resets the rung, and queues a prelude notice —
 * no wake turn. The abort reply gains the additive `aborted.backgroundJobs`
 * count. `session.detach {purge:true}` kills the same way and then drops
 * the records (no zombie wakes against a purged session).
 *
 * Every boundary is injected (pool, orchestrator, prelude sink, scheduler,
 * recorder, model lookup — all structural types), so fake-clock tests drive
 * the whole ladder deterministically and the composition root stays the
 * only place that knows the concrete boundaries.
 */
import {
  setToolDetachPolicy,
  type DetachCall,
  type ToolDetachPolicy,
  type ToolResult,
  type DetachVerdict,
} from "../../toolkit/index.ts";
import { newSessionId } from "../../state/index.ts";
import type { BackgroundJob, DetachRequest, JobSessionState, JobTermReason } from "./types.ts";
import type { JobManagerDeps, JobManagerOptions } from "./types.ts";
import type { PreludeSinkLike, SchedulerLike, WorkerPoolLike } from "./types.ts";
import {
  orchestratorView,
  poolView,
  preludeView,
  schedulerView,
  type OrchestratorLike,
} from "./adapters.ts";
import { buildWakePrompt, liveWorkNotice } from "./wake.ts";
import {
  advanceRung,
  collectPending,
  queueCleared,
  rungDelayMs,
  snapRung,
  sliceToWakeCap,
} from "./ladder.ts";
import type { AbortContext } from "./abort.ts";
import { jobSettledEvent, jobStartedEvent } from "./events.ts";
import { PRUNE_SWEEP_MS, pruneExpiredJobs } from "./prune.ts";

export class JobManager {
  readonly #opts: JobManagerOptions;
  readonly #deps: JobManagerDeps;
  /** Every job, daemon-wide (the CLI/jobs surface reads daemon-wide too). */
  readonly #jobs = new Map<string, BackgroundJob>();
  /** Per-session scheduling state (slots, rung, ladder timer, pending). */
  readonly #sessions = new Map<string, JobSessionState>();
  /** Per-session orchestrator idle subscriptions (one live at a time). */
  readonly #idleSubs = new Map<string, () => void>();
  /**
   * In-flight detachable calls per session (yog#102): armed by the policy's
   * `onArm` the moment the registry's threshold race arms, dropped when the
   * threshold fires (the verdict is decided) or the call settles. A manual
   * `yog bg` detaches the live entry ahead of the timer; a threshold that
   * fires AFTER a manual detach re-answers the SAME jobId (idempotent — the
   * registry's timer cannot be canceled from here, and the engine await
   * must resolve with the row the agent already saw).
   */
  readonly #inFlight = new Map<
    string,
    {
      call: DetachCall;
      timer?: { readonly active: boolean; readonly dueAt: number };
      jobId?: string;
    }
  >();
  /** Per-job cap timers (canceled at settle/terminate, not at unwire-only). */
  readonly #capTimers = new Map<string, { readonly active: boolean; readonly dueAt: number }>();
  /** The hourly settled-job TTL sweep (re-arms itself; one live at most). */
  #pruneTimer?: { readonly active: boolean; readonly dueAt: number };
  /** The fixed sweep cadence: one hour (the TTL itself is configurable). */
  static readonly PRUNE_SWEEP_MS = PRUNE_SWEEP_MS;
  /** Resolved boundary views (no-op when the injection is absent). */
  readonly #sched: SchedulerLike;
  readonly #orch: OrchestratorLike | undefined;
  readonly #poolView: WorkerPoolLike;
  readonly #preludeView: PreludeSinkLike;
  #policyArmed = false;

  constructor(opts: JobManagerOptions, deps: JobManagerDeps = {}) {
    this.#opts = opts;
    this.#deps = deps;
    this.#sched = schedulerView(deps);
    this.#orch = orchestratorView(deps);
    this.#poolView = poolView(deps);
    this.#preludeView = preludeView(deps);
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  /**
   * Arm the module-level detach policy (the toolkit seam). Idempotent: the
   * policy is armed once; the latest manager wins (same pattern as the
   * output budgets).
   */
  wire(): void {
    if (this.#policyArmed) return;
    this.#policyArmed = true;
    setToolDetachPolicy(this.#policy());
    this.#armPruneSweep();
  }

  /** Disarm the detach policy and cancel every timer/subscription. */
  unwire(): void {
    if (this.#policyArmed) setToolDetachPolicy(undefined);
    this.#policyArmed = false;
    this.#cancelAllTimers();
  }

  /** Tear down: unwire + drop state (daemon shutdown). */
  close(): void {
    this.unwire();
    this.#jobs.clear();
    this.#sessions.clear();
    this.#capTimers.clear();
    for (const entry of this.#inFlight.values()) {
      if (entry.timer !== undefined) this.#sched.cancel(entry.timer);
      entry.call.onManualResolve = undefined;
    }
    this.#inFlight.clear();
  }

  /** Cancel every ladder + cap timer and idle subscription (owned only). */
  #cancelAllTimers(): void {
    for (const st of this.#sessions.values()) {
      if (st.ladderTimer !== undefined) {
        this.#sched.cancel(st.ladderTimer);
        st.ladderTimer = undefined;
      }
    }
    for (const handle of this.#capTimers.values()) this.#sched.cancel(handle);
    this.#capTimers.clear();
    if (this.#pruneTimer !== undefined) {
      this.#sched.cancel(this.#pruneTimer);
      this.#pruneTimer = undefined;
    }
    for (const unsub of this.#idleSubs.values()) unsub();
    this.#idleSubs.clear();
  }

  /** Arm the hourly settled-job sweep (re-arms itself after each pass). */
  #armPruneSweep(): void {
    if (this.#pruneTimer !== undefined) return;
    this.#pruneTimer = this.#sched.after(JobManager.PRUNE_SWEEP_MS, () => {
      this.#pruneTimer = undefined;
      pruneExpiredJobs(this.#stateCtx(), this.#opts.jobTtlMs);
      this.#armPruneSweep();
    });
  }

  /** The shared state view (PruneContext; AbortContext extends it). */
  #stateCtx(): {
    jobs: Map<string, BackgroundJob>;
    sessions: Map<string, JobSessionState>;
    idleSubs: Map<string, () => void>;
    sched: SchedulerLike;
  } {
    return {
      jobs: this.#jobs,
      sessions: this.#sessions,
      idleSubs: this.#idleSubs,
      sched: this.#sched,
    };
  }

  // ── injected boundaries (structural, optional) ───────────────────────────

  // ── read surfaces (the agent surface slice consumes these) ───────────────

  /** Jobs for one session, in start order. */
  jobsFor(sessionId: string): BackgroundJob[] {
    return [...this.#jobs.values()].filter((j) => j.sessionId === sessionId);
  }

  /** Every live job, daemon-wide (the agent-CLI has no session context). */
  allJobs(): BackgroundJob[] {
    return [...this.#jobs.values()];
  }

  /** One job by id. */
  job(id: string): BackgroundJob | undefined {
    return this.#jobs.get(id);
  }

  #session(sessionId: string): JobSessionState {
    let st = this.#sessions.get(sessionId);
    if (st === undefined) {
      st = { running: 0, rung: 0, pending: [] };
      this.#sessions.set(sessionId, st);
    }
    return st;
  }

  // ── operator abort (turn.abort while idle) + purge ───────────────────────

  /** The operator-view the abort/purge/wake-stop operators share. */
  #abortCtx(): AbortContext {
    return {
      ...this.#stateCtx(),
      capTimers: this.#capTimers,
      poolView: this.#poolView,
      preludeView: this.#preludeView,
      recordAudit: (job) => this.#recordAudit(job),
      emitEvent: (sessionId, envelope) => this.#emitJobEvent(sessionId, envelope),
    };
  }

  /**
   * Kill every job for the session (idle abort): terminate, wipe timers,
   * reset the rung, and queue the prelude notice — no wake turn. Returns
   * the number of jobs terminated (the reply's `aborted.backgroundJobs`).
   */
  /** The operator view (the abort/purge/wake-stop free functions' state). */
  operator(): AbortContext {
    return this.#abortCtx();
  }

  // ── the detach policy (the toolkit seam) ─────────────────────────────────

  /** Record an in-flight call (policy `onArm`): timer + settle cleanup. */
  #armInFlight(call: DetachCall): void {
    const sessionId = call.sessionId;
    if (sessionId === undefined) return;
    const entry: {
      call: DetachCall;
      timer?: { readonly active: boolean; readonly dueAt: number };
      jobId?: string;
    } = {
      call,
    };
    entry.timer = this.#sched.after(this.#opts.detachMs, () => {
      // The threshold fires now (the registry's own timer); after the
      // verdict the entry is no longer a manual-detach candidate, and the
      // resolver handle must not outlive it.
      if (this.#inFlight.get(sessionId) === entry) this.#inFlight.delete(sessionId);
      entry.call.onManualResolve = undefined;
    });
    // Settled without detaching (a fast call that beat the threshold never
    // consults the policy, but its entry must not linger either).
    void call.result
      .catch(() => undefined)
      .then(() => {
        if (this.#inFlight.get(sessionId) === entry) {
          if (entry.timer !== undefined) this.#sched.cancel(entry.timer);
          entry.call.onManualResolve = undefined;
          this.#inFlight.delete(sessionId);
        }
      });
    this.#inFlight.set(sessionId, entry);
  }

  /**
   * The policy the registry consults at every threshold. Free slot →
   * register + rekey + stamp pid + arm timers and answer `detach`; slots
   * full → terminate (bash: session-keyed kill; generic: abandon).
   * `onArm` records every in-flight call so `yog bg` (yog#102) can detach
   * it ahead of the timer.
   */
  #policy(): ToolDetachPolicy {
    return {
      thresholdMs: this.#opts.detachMs,
      onArm: (call: DetachCall) => this.#armInFlight(call),
      onThreshold: (call: DetachCall) => this.#thresholdVerdict(call),
    };
  }

  /**
   * The policy verdict at every threshold. Free slot → register + rekey +
   * stamp pid + arm timers and answer `detach`; slots full → terminate
   * (bash: session-keyed kill; generic: abandon).
   */
  async #thresholdVerdict(call: DetachCall): Promise<DetachVerdict> {
    const sessionId = call.sessionId;
    if (sessionId === undefined) {
      // Non-session callers (the CLI path): nothing manages them.
      return { kind: "terminate", reason: "background jobs are session-scoped" };
    }
    // A manual `yog bg` may have detached this very call ahead of the
    // timer (yog#102): answer the SAME jobId — the engine await resolves
    // with the row the agent already saw, and no phantom second job is
    // registered over the shared result promise.
    const manual = this.#inFlight.get(sessionId);
    if (manual !== undefined && manual.jobId !== undefined) {
      return { kind: "detach", jobId: manual.jobId };
    }
    const st = this.#session(sessionId);
    // Capacity = live + undelivered pendings (both hold the job's result
    // in memory and both are owed a wake): a slot frees at settle, but the
    // job stays under the cap until DELIVERED — or a busy session piles
    // pendings past its slots and floods the next wake turn.
    const verdict = this.capacityVerdict(sessionId, "terminate");
    if (verdict !== undefined) return await verdict;
    return await this.#detachVerdict(call, sessionId, st);
  }

  /**
   * The capacity check both detach paths share (yog#102): full per-session
   * slots or the daemon-wide ceiling → a verdict of `mode`. The threshold
   * race TERMINATES the call (the model gets an error row now); a manual
   * `yog bg` REFUSES — the caller's shell call keeps running in the
   * foreground. Returns undefined when a slot is free.
   */
  capacityVerdict(
    sessionId: string,
    mode: "terminate" | "refuse",
  ): Promise<DetachVerdict> | undefined {
    const st = this.#session(sessionId);
    const reason =
      st.running + st.pending.length >= this.#opts.maxJobsPerSession
        ? "no free background-job slot"
        : this.#totalUnsettled() >= this.#opts.maxJobsTotal
          ? "max concurrent jobs"
          : undefined;
    if (reason === undefined) return undefined;
    return mode === "terminate"
      ? this.#terminateVerdict(sessionId, reason)
      : Promise.resolve({ kind: "refuse", reason });
  }

  /** No free capacity: kill the call via the session key (bash) / abandon. */
  async #terminateVerdict(sessionId: string, reason: JobTermReason): Promise<DetachVerdict> {
    await this.#poolView?.abortRun(sessionId).catch(() => false);
    return { kind: "terminate", reason };
  }

  /** The daemon-wide count of unsettled jobs (running + undelivered). */
  #totalUnsettled(): number {
    let total = 0;
    for (const st of this.#sessions.values()) total += st.running + st.pending.length;
    return total;
  }

  /** Free slot: register the job, hand over the result, arm the timers. */
  async #detachVerdict(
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
    this.#register(job, st);
    this.#retainResult(job.id, call.result);
    return { kind: "detach", jobId: job.id };
  }

  /** Register the job: row, slot, pool rekey, pid stamp, cap + ladder. */
  #register(job: BackgroundJob, st: JobSessionState): void {
    this.#jobs.set(job.id, job);
    st.running += 1;
    // Retarget the live run under bg:<jobId> so session-keyed aborts can
    // never kill it (the pool drops the session key on rekey).
    this.#poolView.rekeyRun(job.sessionId, `bg:${job.id}`);
    // Stamp the pid out of band (never queues behind the serial chain).
    void this.#stampPid(job.id);
    // The client's drawer runs off the stream, not a poll: job.started
    // carries the fields the row renders (runtime is computed from
    // startedAt until a settled event stamps the real duration).
    this.#emitJobEvent(job.sessionId, jobStartedEvent(job));
    // Cap timer + wake ladder at rung 0 (when nothing is armed yet).
    this.#armCap(job.id);
    this.#armLadder(job.sessionId);
  }

  /** Retain the call's result promise as the job's eventual outcome. */
  #retainResult(jobId: string, result: Promise<ToolResult>): void {
    void result.then(
      (value) => this.#settle(jobId, value, undefined),
      (err: unknown) => this.#settle(jobId, undefined, err),
    );
  }

  /** Stamp the job's pid via the pool's out-of-band query, best effort. */
  async #stampPid(jobId: string): Promise<void> {
    const { runPid } = this.#poolView;
    if (runPid === undefined) return;
    try {
      const ids = await runPid(`bg:${jobId}`);
      const job = this.#jobs.get(jobId);
      if (job !== undefined && ids.pid !== null) job.pid = ids.pid;
    } catch {
      // Forensics only: a missing pid is not a failure.
    }
  }

  /** Arm (or re-arm) the per-job cap timer (`bgJobMaxMs`). */
  #armCap(jobId: string): void {
    const handle = this.#sched.after(this.#opts.jobMaxMs, () => {
      this.#capTimers.delete(jobId);
      this.#terminate(jobId, "max runtime");
    });
    this.#capTimers.set(jobId, handle);
  }

  /** Terminate a running job: pool-keyed kill (bash) or plain abandon. */
  #terminate(jobId: string, reason: JobTermReason): void {
    const job = this.#stampTerminated(jobId, reason);
    if (job === undefined) return;
    // Bash jobs die via the job-keyed abort; generic tools are abandoned.
    void this.#poolView.abortRun(`bg:${jobId}`).catch(() => undefined);
    this.#recordAudit(job);
    this.#markPending(job);
    void this.#maybeDeliver(job.sessionId);
  }

  /** Stamp a running job terminated + release its slot/cap (no delivery). */
  #stampTerminated(jobId: string, reason: JobTermReason): BackgroundJob | undefined {
    const job = this.#jobs.get(jobId);
    if (job === undefined || job.state !== "running") return undefined;
    job.state = "terminated";
    job.termReason = reason;
    job.endedAt = this.#sched.now();
    const st = this.#session(job.sessionId);
    st.running = Math.max(0, st.running - 1);
    this.#cancelCap(jobId);
    return job;
  }

  /** Cancel one job's cap timer (no-op when none is armed). */
  #cancelCap(jobId: string): void {
    const cap = this.#capTimers.get(jobId);
    if (cap === undefined) return;
    this.#sched.cancel(cap);
    this.#capTimers.delete(jobId);
  }

  // ── settle + pending + delivery ──────────────────────────────────────────

  /** The settle bookkeeping: stamp the state (a signal death is a
   *  TERMINATION — but a WAKING one, yog#146), record the audit. */
  #applySettlement(job: BackgroundJob, result: ToolResult | undefined, err: unknown): boolean {
    const signalDeath = isSignalDeath(result);
    job.endedAt = this.#sched.now();
    this.#cancelCap(job.id);
    job.state = signalDeath ? "terminated" : "finished";
    job.termReason = signalDeath ? "killed by signal" : undefined;
    job.result = err !== undefined ? { error: toMessage(err) } : (result ?? {});
    const st = this.#session(job.sessionId);
    st.running = Math.max(0, st.running - 1);
    this.#recordAudit(job);
    return signalDeath;
  }

  /** The delivered outcome pair: the notice IS the job's tool outcome,
   *  delivered as the INVERSE of its detach — a synthetic call (the
   *  original call's name + arguments) paired to the call's TRUE result.
   *  The client's standard pairing renders the real tool component (bash
   *  jobs get the bash chunk), and the model sees a well-formed tool
   *  round. No user-message parsing anywhere. */
  #pushOutcome(job: BackgroundJob, terminated: boolean): void {
    const outcome = terminated ? "terminated" : "finished";
    this.#preludeView.pushResult(job.sessionId, {
      kind: "background jobs",
      // The body is just the completion signal; the exit code and TRUE
      // total runtime live in the paired result (the client's bash chunk
      // header already renders both).
      body: `job ${job.id} ${outcome}`,
      tool: job.tool,
      argsJson: job.argsJson,
      result: job.result,
      exemptFromClamp: true,
    });
  }

  /** The retained result promise settled: record the outcome, maybe deliver. */
  #settle(jobId: string, result: ToolResult | undefined, err: unknown): void {
    const job = this.#jobs.get(jobId);
    if (job === undefined || job.state !== "running") return;
    const terminated = this.#applySettlement(job, result, err);
    this.#pushOutcome(job, terminated);
    this.#emitJobEvent(job.sessionId, jobSettledEvent(job));
    // A signal-death termination WAKES like any settled outcome (the model
    // must react to an external kill — yog#146); only harness-initiated
    // aborts stay silent, and they never reach this path (the abort stamps
    // the job terminated first, so this settle early-returns above).
    this.#markPending(job);
    void this.#maybeDeliver(job.sessionId);
  }

  /** Publish one job-lifecycle envelope on the session's stream channel.
   *  Best effort by contract: the sink (the bus) never throws; a hostile
   *  fake's throw is the caller's bug, not a drawer concern. */
  #emitJobEvent(
    sessionId: string,
    envelope: { type: string; data: Record<string, unknown> },
  ): void {
    this.#deps.jobEvents?.(sessionId, envelope);
  }

  #recordAudit(job: BackgroundJob): void {
    const { recordSettled } = this.#deps;
    if (recordSettled === undefined) return;
    void auditRecord(job, () => this.#sched.now(), recordSettled).catch(() => undefined);
  }

  /**
   * Queue a settled job for delivery (once), and make sure someone wakes
   * the delivery when the session's tail settles: the orchestrator's
   * `onIdle` fires when the tail settles with no newer turn chained, which
   * covers jobs that settle while a foreign turn (or the wake turn itself)
   * is live. The `wakeup` flag stays a parameter because the harness
   * seams may need a silent rider again — but no current caller passes
   * false (yog#146: a settled job always counts as a wake trigger).
   */
  #markPending(job: BackgroundJob, wakeup = true): void {
    if (job.delivered) return;
    const st = this.#session(job.sessionId);
    if (!st.pending.includes(job.id)) st.pending.push(job.id);
    if (wakeup) this.#subscribeIdle(job.sessionId);
  }

  /** Subscribe the tail-settles delivery (one live subscription/session). */
  #subscribeIdle(sessionId: string): void {
    if (this.#idleSubs.has(sessionId)) return;
    const orch = this.#orch;
    if (orch?.onIdle === undefined) return;
    const unsub = orch.onIdle(sessionId, () => {
      this.#idleSubs.delete(sessionId);
      void this.#maybeDeliver(sessionId);
    });
    this.#idleSubs.set(sessionId, unsub);
  }

  /**
   * Deliver pending jobs when the session is idle: one wake turn, one
   * shared prompt, capped at `maxJobsPerWake` jobs (the overflow stays
   * pending and rides the next wake). Busy sessions keep their pending
   * set (rides the next wake or the tail-settles callback).
   */
  async #maybeDeliver(sessionId: string): Promise<void> {
    const st = this.#session(sessionId);
    const orch = this.#orch;
    if (st.pending.length === 0 || orch === undefined) return;
    if (orch.isBusy?.(sessionId) === true) return;
    const jobs = collectPending((id) => this.#jobs.get(id), st.pending);
    if (jobs.length === 0) return;
    // Context-window guard: cap the BATCH of jobs a wake turn delivers.
    // Each job carries its already-truncated streams (up to ~50k serialized
    // chars), so an unbounded batch multiplies that budget: 203 detached
    // jobs once produced a 3.2 MB prompt (turn 635, session fe74e3b7) and a
    // guaranteed 400 from the provider. The cap slices BEFORE the prompt
    // is built (the header must count the delivered slice, not the queue);
    // the overflow stays pending and rides the next wake turn.
    const slice = sliceToWakeCap(jobs, st.pending, this.#opts.maxJobsPerWake);
    st.pending = slice.pending;
    const deliverable = slice.delivered;
    const prompt = buildWakePrompt(deliverable, this.#opts.toolOutputLimit);
    if (prompt === undefined) return;
    for (const job of deliverable) job.delivered = true;
    // Rung resets only when the queue clears; otherwise the rung holds.
    if (queueCleared([...this.#jobs.values()], sessionId)) this.#resetRung(sessionId);
    await this.#runWakeTurn(sessionId, orch, prompt);
    // A deferred overflow rides the same hot-loop guard: the ladder timer
    // re-arms at the current rung and delivers the next slice.
    this.#armLadder(sessionId);
  }

  /** Reset the rung to 0 and drop the ladder timer (queue cleared). */
  #resetRung(sessionId: string): void {
    this.#session(sessionId).rung = 0;
    this.#cancelLadder(sessionId);
  }

  /** Cancel the session's ladder timer, if one is armed. */
  #cancelLadder(sessionId: string): void {
    const st = this.#session(sessionId);
    if (st.ladderTimer === undefined) return;
    this.#sched.cancel(st.ladderTimer);
    st.ladderTimer = undefined;
  }

  /** Fire one wake turn (ordinary turn: own row, events, SSE, revive). */
  async #runWakeTurn(sessionId: string, orch: OrchestratorLike, prompt: string): Promise<void> {
    const lookedUp = await this.#deps.modelFor?.(sessionId);
    const model = lookedUp ?? this.#opts.modelId;
    // The `wake` marker rides the turn row: the transcript summary carries
    // it (turnSummaryRow), so a client can style the wake prompt row as
    // harness-internal instead of user-typed.
    const handle = orch.runTurn(sessionId, { prompt, model, revive: true, wake: true });
    void handle.promise.catch(() => undefined);
  }

  /** Arm the ladder timer at the current rung (never two at once). */
  #armLadder(sessionId: string): void {
    const st = this.#session(sessionId);
    if (st.ladderTimer !== undefined || queueCleared([...this.#jobs.values()], sessionId)) return;
    const ms = rungDelayMs(this.#opts.wakeLadderMs, st.rung);
    st.ladderTimer = this.#sched.after(ms, () => {
      st.ladderTimer = undefined;
      this.#onWake(sessionId);
    });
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
   * The detach itself is the ordinary register path (#register rekeys the
   * live run under `bg:<jobId>` — an ordinary detached job), plus the
   * `--wake` rung seed: the session rung snaps to the requested delay so
   * the first fire lands there, then advances toward the ceiling.
   */
  async detachNow(req: DetachRequest): Promise<DetachVerdict> {
    const { sessionId, callerPgid, wakeMs } = req;
    if (callerPgid !== undefined) {
      const live = this.#poolView.runPid?.(`${sessionId}`);
      const ids = live === undefined ? undefined : await live.catch(() => undefined);
      // A null/mismatched pgid means the run under the session key is not
      // the caller: newer call, detached tail (rekeyed to bg:), or no run.
      if (ids === undefined || ids.pgid === null || ids.pgid !== callerPgid) {
        return { kind: "refuse", reason: "no live foreground run for this session (stale caller)" };
      }
    }
    const st = this.#session(sessionId);
    const refused = this.capacityVerdict(sessionId, "refuse");
    if (refused !== undefined) return await refused;
    // The call to detach is the LIVE one the registry armed (tool, args,
    // startedAt, and the retained result promise) — the CLI handler cannot
    // see any of it. An absent entry means nothing detachable is running
    // for this session (already settled, a detached tail, or no call).
    const manual = this.#inFlight.get(sessionId);
    if (manual === undefined) {
      return {
        kind: "refuse",
        reason: "no live foreground run for this session (already settled or detached)",
      };
    }
    const verdict = await this.#detachVerdict(manual.call, sessionId, st);
    // The manual detach took over the in-flight entry: cancel its
    // threshold timer and stamp the jobId so the LATER threshold fire
    // (the registry's own timer) re-answers the same id (idempotent).
    if (verdict.kind === "detach") {
      if (manual.timer !== undefined) this.#sched.cancel(manual.timer);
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
      this.#cancelLadder(sessionId);
      st.rung = snapRung(this.#opts.wakeLadderMs, wakeMs);
      this.#armLadder(sessionId);
    }
    return verdict;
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
  #onWake(sessionId: string): void {
    const orch = this.#orch;
    const st = this.#session(sessionId);
    const live = [...this.#jobs.values()].filter(
      (j) => j.sessionId === sessionId && j.state === "running" && !j.delivered,
    );
    if (
      live.length > 0 &&
      st.pending.length === 0 &&
      orch !== undefined &&
      orch.isBusy?.(sessionId) !== true
    ) {
      // Live work: the fire IS the wake — one-line notice, revive turn.
      void this.#runWakeTurn(sessionId, orch, liveWorkNotice(live, this.#sched.now()));
    }
    if (st.pending.length === 0) {
      // Nothing settled since the last wake: advance toward the ceiling
      // (over live work too — the fire just woke the model about it).
      st.rung = advanceRung(this.#opts.wakeLadderMs, st.rung);
    }
    void this.#maybeDeliver(sessionId);
    // Keep waking at the (advanced) rung while jobs are live — a hung job
    // occupies its slot and the ladder tops out at the ceiling.
    this.#armLadder(sessionId);
  }
}

function toMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * A signal death (SIGTERM &c. — an external kill, OOM, a stray `pkill`)
 * is a TERMINATION, not a finished outcome — but a DELIVERED one: the
 * model must react to the kill, so the termination wakes like any settled
 * result (yog#146). Only harness-initiated aborts stay silent, and they
 * never reach the classifier: the abort path stamps the job terminated
 * before this classify runs. Classified from the result's `signal`
 * field; the worker threads it (worker main: `close`'s signal arg).
 */
function isSignalDeath(result: ToolResult | undefined): boolean {
  const signal = result?.signal;
  return typeof signal === "string" && signal.length > 0;
}

/** The audit row one settled job produces (shape per ToolCallRecord). */
function auditRecord(
  job: BackgroundJob,
  now: () => number,
  record: (rec: {
    name: string;
    parameters?: unknown;
    result?: unknown;
    error?: string;
    startedAt: number;
    completedAt: number;
    durationMs: number;
    sessionId: string;
  }) => Promise<void>,
): Promise<void> {
  const endedAt = job.endedAt ?? now();
  return record({
    name: job.tool,
    parameters: job.argsJson ?? undefined,
    result: job.result,
    error: typeof job.result?.error === "string" ? job.result.error : undefined,
    startedAt: job.startedAt,
    completedAt: endedAt,
    durationMs: Math.max(0, endedAt - job.startedAt),
    sessionId: job.sessionId,
  });
}
