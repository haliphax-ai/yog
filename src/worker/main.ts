/**
 * Worker process entrypoint.
 *
 * The daemon spawns this process (`node src/worker/main.ts --worker`) to run
 * the persistent-shell `bash` tool on its behalf. The worker speaks JSONL
 * over stdio (see `./protocol.ts`): one request per line on stdin, one
 * response per line on stdout. It processes requests serially (the shell is
 * stateful), and it forwards SIGTERM/SIGINT to the currently-running bash
 * child so teardown never leaves a shell behind.
 */
import { createInterface } from "node:readline";
import { chmod, mkdir, readFile, spawn, writeFile } from "../host.ts";
import type { WorkerAbortResponse, WorkerPidResponse } from "./protocol.ts";
import { decodeFrame, encodeFrame, type WorkerResponse, type WorkerRequest } from "./protocol.ts";
import { buildToolEnv, composeWrapper, resolveStateDir } from "./wrapper.ts";
import { logger } from "../log.ts";

let currentChild: ReturnType<typeof spawn> | undefined;

/**
 * Kill the currently-running bash child (turn abort). The wrapper's EXIT
 * trap captures cwd/env/functions before the process dies, so persistent
 * shell state survives the kill; the next `bash.run` reads that snapshot
 * back. The response carries how the child died (signal or exit code) for
 * diagnostics and the abort audit trail.
 */
function abortCurrentChild(): WorkerAbortResponse {
  const child = currentChild;
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return { ok: true, aborted: false };
  }
  // The wrapper runs `detached` (own process group), so the negative pid
  // signals the whole tree — bash would otherwise defer the signal while a
  // foreground child is running. EPERM/ESRCH fall back to the direct kill.
  try {
    if (child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
    else child.kill("SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
  // `signalCode`/`exitCode` are null until the process is reaped, so after a
  // kill request the response reports SIGTERM even if the child was already
  // on its way out.
  return { ok: true, aborted: true, exitCode: null, signal: "SIGTERM" };
}

/**
 * Reply to the out-of-band `bash.pid` request (mirrors `bash.abort`: it
 * answers the *current* child and never queues behind the serial chain).
 * Pid/pgid are null when no child is running (idle worker).
 */
function currentChildPids(): WorkerPidResponse {
  const child = currentChild;
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return { ok: true, pid: null, pgid: null };
  }
  // pgid === pid for the wrapper child: it was spawned `detached` (own
  // process group), so `kill -- -<pid>` addresses the whole tree.
  const pid = child.pid ?? null;
  return { ok: true, pid, pgid: pid };
}

/**
 * Run one script through the persistent-shell wrapper. `stateDir` is
 * resolved here (worker side) before spawning: the daemon supplies the
 * absolute per-session directory, while a relative value is resolved
 * against the agent's HOME — the capture trap inherits the shell's
 * *final* cwd, so a relative dir would follow the script's own `cd` and
 * scatter state across whatever directories the script visited. The
 * snapshot must live at a fixed, absolute path.
 */
async function runBash(payload: {
  script: string;
  stateDir?: string;
  restore?: Partial<import("./protocol.ts").ShellSnapshot>;
  extraPath?: readonly string[];
  cliBin?: string;
  sessionId?: string;
}): Promise<WorkerResponse> {
  const script = payload.script;
  const extraPath = payload.extraPath ?? [];
  const cliBin = payload.cliBin;
  const sessionId = payload.sessionId;
  const stateDirArg = payload.stateDir;
  const restore = payload.restore;
  const agentHome = process.env["HOME"] ?? "/root";
  const stateDir = resolveStateDir(stateDirArg, agentHome);
  if (stateDir && restore) {
    await hydrateState(stateDir, restore);
  }
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      // `detached` gives the wrapper its own process group so an abort can
      // kill the whole tree (bash defers a plain SIGTERM while a foreground
      // child like `sleep` is running — the group kill reaches the child).
      child = spawn("bash", ["-c", composeWrapper(cliBin, extraPath), "harness", script], {
        cwd: agentHome,
        env: buildToolEnv(stateDir, sessionId),
        detached: true,
      });
    } catch (err) {
      resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }
    currentChild = child;

    const out: Buffer[] = [];
    const errOut: Buffer[] = [];
    child.stdout?.on("data", (d: Buffer) => out.push(d));
    child.stderr?.on("data", (d: Buffer) => errOut.push(d));

    let settled = false;
    const settle = (resp: WorkerResponse): void => {
      if (settled) return;
      settled = true;
      if (currentChild === child) currentChild = undefined;
      resolve(resp);
    };

    child.on("error", (err) => settle({ ok: false, error: err.message }));
    child.on("close", (code, signal) => {
      void (async () => {
        settle({
          ok: true,
          stdout: Buffer.concat(out).toString("utf8"),
          stderr: Buffer.concat(errOut).toString("utf8"),
          exitCode: code,
          // Death signal: non-null exactly when the child was killed
          // (SIGTERM from an external kill/OOM/stray pkill). The jobs
          // manager classifies on this — a signal death is a TERMINATION
          // that still wakes (yog#146).
          signal: signal ?? null,
          state: await readState(stateDir),
          // Settle-time forensics: the wrapper child's ids so the agent can
          // `kill -- -<pid>` the tree even after a job detaches.
          pid: child.pid,
          pgid: child.pid,
        });
      })();
    });
  });
}

/** Restore a prior shell snapshot into the state dir before a run. */
async function hydrateState(
  stateDir: string,
  restore: Partial<import("./protocol.ts").ShellSnapshot>,
): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o775 });
  // mkdir's mode is masked by umask; chmod makes the per-session dir
  // group-writable so the daemon (same group in the container image)
  // can prune it at the next start-up.
  await chmod(stateDir, 0o775).catch(() => {});
  if (restore.cwd !== undefined) await writeFile(`${stateDir}/cwd`, restore.cwd);
  if (restore.env !== undefined) await writeFile(`${stateDir}/env`, restore.env);
  if (restore.functions !== undefined) await writeFile(`${stateDir}/functions`, restore.functions);
}

/** Read the persisted shell-state snapshot back for the response. */
async function readState(
  stateDir?: string,
): Promise<{ cwd: string; env: string; functions: string } | undefined> {
  if (!stateDir) return undefined;
  const [cwd, env, functions] = await Promise.all([
    readFileSafe(`${stateDir}/cwd`),
    readFileSafe(`${stateDir}/env`),
    readFileSafe(`${stateDir}/functions`),
  ]);
  if (cwd === undefined && env === undefined && functions === undefined) return undefined;
  return { cwd: cwd ?? "", env: env ?? "", functions: functions ?? "" };
}

/** Read a file, tolerating absence (returns undefined). */
async function readFileSafe(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

function forwardSignal(signal: NodeJS.Signals): void {
  currentChild?.kill(signal);
  // Give the shell a moment to die, then force exit.
  setTimeout(() => process.exit(signal === "SIGTERM" ? 143 : 130), 1000).unref();
}

process.on("SIGTERM", () => forwardSignal("SIGTERM"));
process.on("SIGINT", () => forwardSignal("SIGINT"));

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain: Promise<void> = Promise.resolve();

rl.on("line", (line) => {
  // bash.abort is handled out-of-band: it does not touch the shell, and it
  // must preempt the currently-running script (the serial chain would hold
  // it hostage until that script exits — the opposite of aborting it).
  let frame: { id: number; payload: unknown } | undefined;
  try {
    frame = decodeFrame(line);
  } catch (err) {
    logger.error(`[worker] dropping bad frame: ${(err as Error).message}`);
    return;
  }
  if (!frame) return;

  const payload = frame.payload as WorkerRequest;
  if (payload.type === "bash.abort") {
    process.stdout.write(encodeFrame(frame.id, abortCurrentChild()));
    return;
  }
  // bash.pid is likewise out-of-band: it reports the current child without
  // queueing behind the serial chain (a long script must not hide its pid).
  if (payload.type === "bash.pid") {
    process.stdout.write(encodeFrame(frame.id, currentChildPids()));
    return;
  }

  chain = chain.then(async () => {
    let resp: WorkerResponse;
    if (payload.type === "bash.run") {
      resp = await runBash(payload);
    } else {
      resp = { ok: false, error: `unknown request type: ${JSON.stringify(payload)}` };
    }
    process.stdout.write(encodeFrame(frame.id, resp));
  });
});

rl.on("close", () => {
  chain.then(() => process.exit(0)).catch(() => process.exit(1));
});
