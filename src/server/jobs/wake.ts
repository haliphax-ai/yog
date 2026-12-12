/**
 * Wake-turn prompt builder (yog#91): one shared prompt per wake turn, one
 * block per finished-unclaimed job. Per-job truncation reuses the toolkit's
 * `fairTruncate` against the tool-output budget, so a huge detached build
 * log cannot nuke the context at delivery time (the retained result was
 * already capped at detach; this is the prompt-side guard).
 *
 * Also here: the one-line running notice a ladder fire sends over live
 * work (yog#101) — the fire WAKES the model instead of dead-ending.
 */
import { fairTruncate } from "../../toolkit/index.ts";
import type { BackgroundJob } from "./types.ts";

/** Serialize any JSON-ish value compactly (never throws — circulars degrade). */
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return String(value);
  }
}

/** The truncated `{stdout, stderr}` pair for one job (serialized budget). */
function truncatePair(job: BackgroundJob, budget: number): { stdout: string; stderr: string } {
  const out = typeof job.result?.stdout === "string" ? job.result.stdout : "";
  const err = typeof job.result?.stderr === "string" ? job.result.stderr : "";
  const [stdout, stderr] = fairTruncate(out, err, budget);
  return { stdout, stderr };
}

/** One job's delivery block (the per-job half of the shared prompt). */
export function jobBlock(job: BackgroundJob, budget: number): string {
  const elapsed = ((job.endedAt ?? 0) - job.startedAt).toString();
  const lines: string[] = [
    `job ${job.id}`,
    `session: ${job.sessionId}`,
    `tool: ${job.tool}`,
    `args: ${safeJson(job.argsJson)}`,
    `elapsed: ${elapsed}ms`,
  ];
  if (job.state === "terminated") {
    lines.push(`termination: ${job.termReason ?? "terminated"}`);
  }
  if (job.pid !== undefined) lines.push(`pid: ${job.pid}`);
  if (job.state === "finished") {
    const { stdout, stderr } = truncatePair(job, budget);
    lines.push(`exitCode: ${String(job.result?.exitCode ?? "null")}`);
    if (stdout !== "") lines.push(`stdout: ${stdout}`);
    if (stderr !== "") lines.push(`stderr: ${stderr}`);
    const rest = { ...job.result };
    delete (rest as Record<string, unknown>).stdout;
    delete (rest as Record<string, unknown>).stderr;
    delete (rest as Record<string, unknown>).error;
    const extra = safeJson(rest);
    if (extra !== "{}") lines.push(`result: ${extra}`);
  }
  if (typeof job.result?.error === "string") lines.push(`error: ${job.result.error}`);
  return lines.join("\n");
}

/** One `still running` line for a live job (the fire-notice block). */
function runningLine(job: BackgroundJob, now: number): string {
  return `${job.id} — ${job.tool}, ${settleSeconds(job.startedAt, now)}s`;
}

/**
 * The one-line notice a ladder fire over live work sends (yog#101): the
 * fire's content IS the wake — the model decides (kill the job, do side
 * work, or keep waiting), pointed at `yog jobs <id>` for a job's detail.
 */
export function liveWorkNotice(jobs: readonly BackgroundJob[], now: number): string {
  const lines = jobs.map((job) => runningLine(job, now));
  return `[background jobs] still running: ${lines.join("; ")}. Run \`yog jobs <id>\` for a job's detail — decide: kill it, do side work, or keep waiting.`;
}

/**
 * The shared wake prompt: one header, one block per job. Returns undefined
 * when there is nothing to deliver (never arm a wake for an empty batch).
 */
export function buildWakePrompt(
  jobs: readonly BackgroundJob[],
  budget: number,
): string | undefined {
  if (jobs.length === 0) return undefined;
  const header = `[background jobs] ${jobs.length} delivered: results are attached below. Use them to continue your work; do not re-run the tools.`;
  return [header, ...jobs.map((job) => jobBlock(job, budget))].join("\n\n");
}

/** One-line result summary for the settle notice (the drawer's exit cell). */
export function settleNoticeResult(result: unknown): string {
  const r = (result ?? {}) as { exitCode?: unknown; error?: unknown };
  if (typeof r.error === "string" && r.error !== "") return `error: ${r.error}`;
  return typeof r.exitCode === "number" ? `exit ${r.exitCode}` : "done";
}

/** The job's total runtime in seconds (one decimal). */
export function settleSeconds(startedAt: number, endedAt: number): number {
  return Math.max(0, Math.round((endedAt - startedAt) / 100) / 10);
}
