/**
 * The `bg` command for the agent-CLI registry (yog#102): agent-intentional
 * background detach — fire the threshold race on demand.
 *
 * The agent, mid-call, decides a bash invocation is long-running work and
 * detaches it NOW instead of waiting for the 60s threshold: `yog bg` (or
 * `yog bg --wake 2m` to seed the wake ladder at that delay). The command
 * carries no work of its own — it names the CALLER'S live tool run, which
 * the manager has recorded since the registry armed its threshold race.
 *
 * Error matrix (all refusals — the caller's shell call survives):
 * - no session context (YOG_SESSION_ID missing — not run from a wrapper);
 * - unknown session / no live foreground run / already settled / stale
 *   caller (pgid mismatch): one refusal line each;
 * - capacity full: refuse (NOT terminate — the caller's own call is the
 *   work in question and must not be killed).
 *
 * Success echoes the job id (`bg_<id>`) — the `yog jobs <id>` handle.
 */
import type { JobManager } from "../jobs/index.ts";
import { registerCommand, type CliCommand, type CliCallContext } from "../cli.ts";

/** Parse a human duration (`30s`, `2m`, `1h`, or bare ms). */
export function parseDurationMs(raw: string): number | undefined {
  const m = /^(\d+)(ms|s|m|h)?$/.exec(raw.trim());
  if (m === null) return undefined;
  const n = Number.parseInt(m[1]!, 10);
  const unit = m[2] ?? "ms";
  const scale = unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : 3_600_000;
  return n * scale;
}

/** Either a parsed `--wake` value or the refusal line to print. */
type WakeParse = { wakeMs?: number; error?: string };

/** Parse the two `--wake` forms (`--wake 2m`, `--wake=2m`) into a duration. */
function parseWakeArg(raw: string): WakeParse {
  const parsed = parseDurationMs(raw);
  if (parsed === undefined || parsed <= 0) {
    return { error: `error: invalid --wake duration "${raw}"\n` };
  }
  return { wakeMs: parsed };
}

/**
 * Parse the `bg` arguments: at most one `--wake` (either form). Returns
 * the parsed wake delay or the refusal line to print.
 */
function parseArgs(args: readonly string[]): WakeParse {
  let result: WakeParse = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const isSplit = arg === "--wake";
    const isInline = arg.startsWith("--wake=");
    if (!isSplit && !isInline) {
      return { error: `error: unknown option "${arg}" (expected --wake <duration>)\n` };
    }
    const raw = isSplit ? args[++i] : arg.slice("--wake=".length);
    if (raw === undefined) {
      return { error: "error: --wake requires a duration (e.g. 2m)\n" };
    }
    const parsed = parseDurationMs(raw);
    if (parsed === undefined || parsed <= 0) {
      return { error: `error: invalid --wake duration "${raw}"\n` };
    }
    result = { wakeMs: parsed };
  }
  return result;
}

/** The command the agent-CLI registry serves for manual detach. */
export function bgCliCommand(manager: Pick<JobManager, "detachNow">): CliCommand {
  return {
    name: "bg",
    description:
      "Detach this call into a background job now ([--wake <duration>] seeds the wake ladder)",
    usage: "bg [--wake <duration>]",
    async execute(args, context: CliCallContext | undefined) {
      const sessionId = context?.sessionId;
      if (sessionId === undefined || sessionId === "") {
        return "error: no session context (yog bg must run inside a session's bash call)\n";
      }
      const parsed = parseArgs(args);
      if (parsed.error !== undefined) return parsed.error;
      const pgid = context?.pgid;
      const verdict = await manager.detachNow({
        sessionId,
        ...(pgid !== undefined ? { callerPgid: pgid } : {}),
        ...(parsed.wakeMs !== undefined ? { wakeMs: parsed.wakeMs } : {}),
      });
      if (verdict.kind === "detach") return `${verdict.jobId}\n`;
      return `error: ${verdict.reason}\n`;
    },
  };
}

/** Register the `bg` command with the agent-CLI registry. */
export function registerBgCliCommand(manager: Pick<JobManager, "detachNow">): void {
  registerCommand(bgCliCommand(manager));
}
