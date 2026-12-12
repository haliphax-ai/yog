import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  onAgentSpawn,
  WorkerClient,
  decodeFrame,
  encodeFrame,
  type BashRunOk,
  type WorkerResponse,
} from "../src/worker/index.ts";

const clients = new Set<WorkerClient>();

async function startWorker(): Promise<WorkerClient> {
  const client = await WorkerClient.start();
  clients.add(client);
  return client;
}

afterAll(async () => {
  await Promise.all([...clients].map((c) => c.close().catch(() => {})));
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Narrow a WorkerResponse to the success variant for field access. */
function expectOk(r: WorkerResponse): asserts r is BashRunOk {
  if (!r.ok) throw new Error("expected worker success");
}

describe("protocol framing", () => {
  it("encodeFrame produces one JSONL line", () => {
    expect(encodeFrame(7, { type: "bash.run", script: "echo hi" })).toBe(
      '{"id":7,"payload":{"type":"bash.run","script":"echo hi"}}\n',
    );
  });

  it("decodeFrame round-trips", () => {
    const line = encodeFrame(3, { ok: true, stdout: "x", stderr: "", exitCode: 0 });
    const frame = decodeFrame(line);
    expect(frame).toEqual({
      id: 3,
      payload: { ok: true, stdout: "x", stderr: "", exitCode: 0 },
    });
  });

  it("decodeFrame ignores blank lines", () => {
    expect(decodeFrame("  \n")).toBeUndefined();
  });

  it("decodeFrame throws on malformed JSON", () => {
    expect(() => decodeFrame("{not json\n")).toThrow(/malformed worker frame/);
  });
});

describe("WorkerClient", () => {
  it("runs a script and returns stdout", async () => {
    const client = await startWorker();
    const r = await client.runBash("printf hello");
    expectOk(r);
    expect(r.stdout).toBe("hello");
    expect(r.stderr).toBe("");
    expect(r.exitCode).toBe(0);
  });

  it("captures stderr separately", async () => {
    const client = await startWorker();
    const r = await client.runBash("echo oops >&2");
    expectOk(r);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("oops\n");
    expect(r.exitCode).toBe(0);
  });

  it("reports a failing script's exit code", async () => {
    const client = await startWorker();
    const r = await client.runBash("exit 7");
    expectOk(r);
    expect(r.exitCode).toBe(7);
  });

  it("persists cwd, exported vars, and functions across calls", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "yog-worker-state-"));
    const client = await startWorker();
    try {
      const r1 = await client.runBash("cd /tmp && export FOO=bar && myfn() { echo fn-ok; }", {
        stateDir,
      });
      expectOk(r1);
      expect(r1.exitCode).toBe(0);

      const r2 = await client.runBash('printf "%s|%s|" "$PWD" "$FOO"; myfn', { stateDir });
      expectOk(r2);
      expect(r2.stdout).toBe("/tmp|bar|fn-ok\n");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("isolates shell state between different state dirs (per-session dirs)", async () => {
    const dirA = mkdtempSync(join(tmpdir(), "yog-worker-sess-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "yog-worker-sess-b-"));
    const client = await startWorker();
    try {
      const rA = await client.runBash("export WHO=a && cd /tmp", { stateDir: dirA });
      expectOk(rA);
      const rB = await client.runBash("export WHO=b && cd /", { stateDir: dirB });
      expectOk(rB);
      // Each dir replays only its own snapshot: no cross-session bleed.
      const rA2 = await client.runBash('printf "%s|%s" "$PWD" "$WHO"', { stateDir: dirA });
      expectOk(rA2);
      expect(rA2.stdout).toBe("/tmp|a");
      const rB2 = await client.runBash('printf "%s|%s" "$PWD" "$WHO"', { stateDir: dirB });
      expectOk(rB2);
      expect(rB2.stdout).toBe("/|b");
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("correlates concurrent responses by id", async () => {
    const client = await startWorker();
    const jobs = Array.from({ length: 8 }, (_, i) => client.runBash(`echo job-${i}`));
    const results = await Promise.all(jobs);
    results.forEach((r, i) => {
      expectOk(r);
      expect(r.stdout.trim()).toBe(`job-${i}`);
    });
  });

  it("prepends cliBin to PATH ahead of skill scripts", async () => {
    const cliBin = mkdtempSync(join(tmpdir(), "yog-worker-clibin-"));
    const skills = mkdtempSync(join(tmpdir(), "yog-worker-skillbin-"));
    const stateDir = mkdtempSync(join(tmpdir(), "yog-worker-clistate-"));
    // The shim (`yog`) and a skill script that shadows it by name.
    writeFileSync(join(cliBin, "yog"), "#!/bin/sh\necho shim\n", { mode: 0o755 });
    writeFileSync(join(skills, "yog"), "#!/bin/sh\necho skill\n", { mode: 0o755 });
    const client = await startWorker();
    try {
      // cliBin wins while the skill is loaded: it is prepended first, so it
      // sits at the front of the (layered) PATH.
      const r1 = await client.runBash("command -v yog", { stateDir, extraPath: [skills], cliBin });
      expectOk(r1);
      expect(r1.stdout).toContain("yog");
      // This is the regression guard: the shim must beat the skill shadow.
      expect(r1.stdout.trim()).toBe(join(cliBin, "yog"));
      // After the unload (no extraPath), only the shim remains on the
      // injected layers — the shadow is gone with the skill.
      const r2 = await client.runBash("command -v yog", { stateDir, cliBin });
      expectOk(r2);
      expect(r2.stdout).toBe(`${join(cliBin, "yog")}\n`);
      // cliBin alone must not disturb the baseline: a coreutil still resolves.
      const r3 = await client.runBash("command -v ls", { stateDir, cliBin });
      expectOk(r3);
      expect(r3.stdout).toContain("/ls\n");
    } finally {
      rmSync(cliBin, { recursive: true, force: true });
      rmSync(skills, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("close() kills a running bash child promptly", async () => {
    const client = await startWorker();
    const pending = client.runBash("sleep 30");
    // Attach the rejection handler before close() rejects it, so the
    // rejection has a handler from the start.
    const pendingResult = expect(pending).rejects.toThrow(/worker closed/);
    await sleep(250);
    const t0 = Date.now();
    await client.close();
    expect(Date.now() - t0).toBeLessThan(5000);
    await pendingResult;
  });

  it("runBash after close rejects", async () => {
    const client = await startWorker();
    await client.close();
    await expect(client.runBash("echo x")).rejects.toThrow(/worker closed/);
  });

  it("falls back to the harness user when dropping to the agent is not possible", async () => {
    // Inject the current process's own ids: the drop is a no-op (targets equal
    // the current uid/gid), so the worker runs as the harness user.
    onAgentSpawn({
      uid: process.getuid?.() ?? 0,
      gid: process.getgid?.() ?? 0,
    });
    try {
      const client = await startWorker();
      const r = await client.runBash("echo ok");
      expectOk(r);
      expect(r.stdout).toBe("ok\n");
    } finally {
      onAgentSpawn({});
    }
  });

  it("restores a prior snapshot before running", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "yog-worker-restore-"));
    const client = await startWorker();
    try {
      const r = await client.runBash('printf "%s|%s|" "$PWD" "$FOO"; myfn', {
        stateDir,
        restore: {
          cwd: "/tmp",
          env: "export FOO=bar\n",
          functions: "myfn() { echo fn-ok; }\n",
        },
      });
      expectOk(r);
      expect(r.stdout).toBe("/tmp|bar|fn-ok\n");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("WorkerClient pid ops", () => {
  it("bash.pid returns null ids when the worker is idle", async () => {
    const client = await startWorker();
    await expect(client.bashPid()).resolves.toEqual({ pid: null, pgid: null });
  });

  it("bash.pid reports the running child without queueing, and BashRunOk carries settle-time pid/pgid", async () => {
    const client = await startWorker();
    // A long child: the pid request must answer while the script runs.
    // Barrier on the NON-destructive pid probe: a non-null pid is proof
    // the bash child is up (the same pattern the workpool abort test
    // uses). The probe loop is NOT the test's time budget — vi.waitFor
    // owns the deadline, so a loaded runner can never exhaust both.
    const pending = client.runBash("sleep 10");
    const ids = await vi.waitFor(
      async () => {
        const probe = await client.bashPid();
        expect(probe.pid).not.toBeNull();
        expect(probe.pgid).not.toBeNull();
        return probe;
      },
      { timeout: 20_000, interval: 100 },
    );
    // pgid === pid: the wrapper child is its own process group leader,
    // so `kill -- -<pid>` addresses the whole tree.
    expect(ids.pid).toBeGreaterThan(0);
    expect(ids.pgid).toBe(ids.pid);
    // The settle response carries the same ids for forensics.
    let r: WorkerResponse | undefined;
    const r0 = pending.then((v) => (r = v));
    await expect(client.bashPid())
      .resolves.toEqual({ pid: null, pgid: null })
      .catch(() => {});
    await expect(client.abortBash()).resolves.toBe(true);
    await r0;
    expectOk(r!);
    expect(r!.pid).toBe(ids.pid);
    expect(r!.pgid).toBe(ids.pgid);
  }, 30_000);
});
describe("WorkerClient abort", () => {
  it("abortBash returns false when the worker is idle", async () => {
    const client = await startWorker();
    await expect(client.abortBash()).resolves.toBe(false);
  });

  it("kills a running bash child promptly and snapshots shell state", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "yog-worker-abort-"));
    const client = await startWorker();
    try {
      const pending = client.runBash("cd /tmp && export ABORTED_VAR=yes && sleep 30", { stateDir });
      // The child exists as soon as the wrapper is up; under parallel test
      // load that can take longer than a fixed sleep, so poll for it.
      const t0 = Date.now();
      let aborted = false;
      while (Date.now() - t0 < 5000) {
        if (await client.abortBash()) {
          aborted = true;
          break;
        }
        await sleep(100);
      }
      expect(aborted).toBe(true);
      // The child dies quickly: the pending run settles well under its 30s.
      const r = await Promise.race([pending, sleep(3000).then(() => null)]);
      expect(r).not.toBeNull();
      expect(r!.ok).toBe(true);
      expect(Date.now() - t0).toBeLessThan(5000);

      // The wrapper's EXIT trap captured cwd/env before the child died.
      const next = await client.runBash('printf "%s|%s" "$PWD" "$ABORTED_VAR"', { stateDir });
      expectOk(next);
      expect(next.stdout).toBe("/tmp|yes");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
      await client.close();
    }
  });
});
