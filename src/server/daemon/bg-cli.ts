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
      let wakeMs: number | undefined;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (arg === "--wake") {
          const value = args[++i];
          if (value === undefined) return "error: --wake requires a duration (e.g. 2m)\n";
          const parsed = parseDurationMs(value);
          if (parsed === undefined || parsed <= 0) {
<<<<<<< HEAD
            return `error: invalid --wake duration "${value}"\n`;
=======
            return `error: invalid --wake duration \"${value}\"\n`;
>>>>>>> 4587e71 (feat(jobs): yog bg — agent-intentional background detach (yog#102))
          }
          wakeMs = parsed;
        } else if (arg.startsWith("--wake=")) {
          const parsed = parseDurationMs(arg.slice("--wake=".length));
          if (parsed === undefined || parsed <= 0) {
<<<<<<< HEAD
            return `error: invalid --wake duration "${arg.slice("--wake=".length)}"\n`;
          }
          wakeMs = parsed;
        } else {
          return `error: unknown option "${arg}" (expected --wake <duration>)\n`;
=======
            return `error: invalid --wake duration \"${arg.slice("--wake=".length)}\"\n`;
          }
          wakeMs = parsed;
        } else {
          return `error: unknown option \"${arg}\" (expected --wake <duration>)\n`;
>>>>>>> 4587e71 (feat(jobs): yog bg — agent-intentional background detach (yog#102))
        }
      }
      const pgid = context?.pgid;
      const verdict = await manager.detachNow({
        sessionId,
        ...(pgid !== undefined ? { callerPgid: pgid } : {}),
        ...(wakeMs !== undefined ? { wakeMs } : {}),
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
