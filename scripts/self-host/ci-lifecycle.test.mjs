import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "cloudmarkup-lifecycle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const scripts = join(dir, "scripts/self-host");
  await mkdir(scripts, { recursive: true });
  const launcher = join(scripts, "self-host.mjs");
  await copyFile(new URL("./self-host.mjs", import.meta.url), launcher);
  const privateDir = await mkdtemp(
    join(tmpdir(), "cloudmarkup-lifecycle-inputs-"),
  );
  t.after(() => rm(privateDir, { recursive: true, force: true }));
  const file = join(privateDir, "fixture");
  await writeFile(file, "{}");
  const lock = join(
    dir,
    ".cache/self-host/cloudmarkup-ci-lifecycle/operator.lock",
  );
  const trace = join(dir, "trace");
  const state = join(dir, "app-state");
  await writeFile(trace, "");
  const env = {
    PATH: dir,
    MOCK_TRACE: trace,
    MOCK_STATE: state,
    MOCK_LOCK: lock,
    CLOUDMARKUP_SELF_HOST_PROJECT: "cloudmarkup-ci-lifecycle",
    CLOUDMARKUP_SELF_HOST_CI_RESOURCES: "1",
    CLOUDMARKUP_SELF_HOST_IMAGE: "cloudmarkup-ci-lifecycle:local",
    CLOUDMARKUP_NODE_IMAGE: "fixture.invalid/node@sha256:" + "a".repeat(64),
    CLOUDMARKUP_GO_IMAGE: "fixture.invalid/go@sha256:" + "a".repeat(64),
    CLOUDMARKUP_POSTGRES_IMAGE: "fixture.invalid/pg@sha256:" + "a".repeat(64),
    CLOUDMARKUP_SELF_HOST_CONFIGURATION_SOURCE: file,
    CLOUDMARKUP_POSTGRES_OWNER_PASSWORD_FILE: file,
    CLOUDMARKUP_MIGRATOR_PASSWORD_FILE: file,
    CLOUDMARKUP_OPERATOR_CONFIGURATION_SOURCE: file,
    CLOUDMARKUP_PROVISIONING_CONFIGURATION_SOURCE: file,
    CLOUDMARKUP_OWNER_CONFIGURATION_SOURCE: file,
    CLOUDMARKUP_RUNTIME_SECRETS_DIRECTORY: privateDir,
    CLOUDMARKUP_DATABASE_SECRETS_DIRECTORY: privateDir,
  };
  await writeFile(
    join(dir, "docker"),
    `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const { MOCK_TRACE, MOCK_STATE, MOCK_MODE, MOCK_LOCK } = process.env;
const record = (entry) => appendFileSync(MOCK_TRACE, entry + "\\n");
const app = () => existsSync(MOCK_STATE) ? readFileSync(MOCK_STATE, "utf8") : "";
const observed = (entry) => readFileSync(MOCK_TRACE, "utf8").includes(entry + "\\n");
const replaced = MOCK_MODE === "restart-replace";
const appImage = MOCK_MODE === "restart-retag" && observed("app up acknowledged") ? "f" : "d";
const ids = {
  app: replaced && observed("app up acknowledged") ? "1".repeat(64) : "a".repeat(64),
  postgres: replaced && observed("postgres up") ? "2".repeat(64) : "b".repeat(64),
};
if (MOCK_MODE.startsWith("restart-") && args[0] !== "info" && !args.includes("version")) {
  if (!existsSync(MOCK_LOCK) || readFileSync(MOCK_LOCK, "utf8").trim() !== String(process.ppid))
    process.exit(9);
}
if (args[0] === "info") console.log("linux");
else if (args.includes("version")) console.log("2.40");
else if (args[0] === "image" && args[1] === "inspect") {
  const reference = args.at(-1);
  if (reference === process.env.CLOUDMARKUP_SELF_HOST_IMAGE)
    console.log("sha256:" + appImage.repeat(64));
  else if (reference === process.env.CLOUDMARKUP_POSTGRES_IMAGE)
    console.log("sha256:" + "e".repeat(64));
  else process.exitCode = 9;
}
else if (args[0] === "inspect") {
  const format = args[args.indexOf("--format") + 1];
  if (format.includes("{{.HostConfig.Memory}}")) {
    const id = args.at(-1);
    if (id !== ids.app && id !== ids.postgres) process.exit(9);
    const service = id === ids.app ? "app" : "postgres";
    const limits = service === "app" ? "2147483648 2000000000" : "1073741824 1000000000";
    console.log(id + " true " + process.env.CLOUDMARKUP_SELF_HOST_PROJECT + " " + service + " False " + limits);
  } else if (args.includes("--type")) {
    if (!existsSync(MOCK_LOCK)) process.exit(9);
    const id = args.at(-1);
    const service = id === ids.app ? "app" : "postgres";
    const postgres = service === "postgres";
    if (!format.includes('(index . "Id")') ||
        (postgres ? !format.includes('index .State "Health"') : !format.endsWith(',"health":null}')))
      process.exit(9);
    const project = process.env.CLOUDMARKUP_SELF_HOST_PROJECT;
    const volume = postgres ? "postgres-data" : "objects";
    const changed = postgres && observed("observe postgres");
    const started = postgres
      ? (replaced && observed("postgres up")) ||
        (MOCK_MODE === "restart-pg-drift" && observed("app stop"))
      : observed("app up acknowledged") && MOCK_MODE !== "restart-stale";
    const postProbeDrift = postgres && MOCK_MODE === "restart-probe-drift" && observed("cgroup postgres");
    const status = postgres ? "running" : app();
    record("observe " + service);
    console.log(JSON.stringify({
      id,
      image: "sha256:" + (changed && MOCK_MODE === "image" ? "f" : postgres ? "e" : appImage).repeat(64),
      project: changed && MOCK_MODE === "project" ? "peer" : project,
      service: changed && MOCK_MODE === "role" ? "app" : service,
      oneoff: "False",
      running: status === "running",
      status,
      exitCode: status === "exited" && MOCK_MODE === "restart-unclean" ? 137 : 0,
      health: postgres && changed && MOCK_MODE === "missing-pg-health" ? undefined
        : postgres && changed && MOCK_MODE === "unhealthy-pg" ? "unhealthy"
          : postgres ? "healthy" : null,
      paused: false,
      restarting: false,
      dead: false,
      oomKilled: false,
      startedAt: "2026-12-20T00:00:00.12345678" +
        (started || postProbeDrift || (changed && MOCK_MODE === "generation")
          ? "1Z" : changed && MOCK_MODE === "unknown" ? "xZ" : "0Z"),
      mounts: [{
        Type: "volume",
        Name: (changed && MOCK_MODE === "volume") ||
          (postgres && MOCK_MODE === "restart-wrong-mount" && observed("postgres up"))
          ? project + "_objects" : project + "_" + volume,
        Destination: postgres ? "/var/lib/postgresql/data" : "/data/cloudmarkup",
        Driver: "local",
        RW: true,
      }],
    }));
  } else if (args.includes("{{.Image}}")) console.log("sha256:" + "d".repeat(64));
  else if (args.at(-1) === ids.postgres) console.log(JSON.stringify({ Running: true, Status: "running", Health: { Status: "healthy" } }));
  else {
    const status = app();
    if (status && MOCK_MODE === "partial-running" && !readFileSync(MOCK_TRACE, "utf8").includes("missed app inspect")) {
      record("missed app inspect");
      process.exit(9);
    }
    const unclean = MOCK_MODE === "unclean" || MOCK_MODE === "restart-unclean";
    console.log(JSON.stringify({ Running: status === "running", Status: status, ExitCode: status === "exited" && unclean ? 137 : 0, OOMKilled: false }));
  }
} else if (args.includes("ps")) {
  const pg = args.at(-1) === "postgres";
  const replacement = MOCK_MODE === "replacement" && readFileSync(MOCK_TRACE, "utf8").includes("observe postgres\\n");
  console.log(pg ? (replacement ? "c".repeat(64) : ids.postgres) : app() ? ids.app : "");
} else if (args[0] === "exec") {
  const service = args[3] === ids.app ? "app" : args[3] === ids.postgres ? "postgres" : undefined;
  if (!service || args.slice(4).join(" ") !== "cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/cpu.max")
    process.exit(9);
  record("cgroup " + service);
  console.log(service === "app" ? "2147483648\\n200000 100000"
    : MOCK_MODE === "restart-limits" ? "max\\n100000 100000" : "1073741824\\n100000 100000");
} else if (args.includes("run")) {
  console.log(JSON.stringify({ v1Candidates: MOCK_MODE === "partial" ? 1 : 0 }));
} else if (args.includes("up") && args.at(-1) === "postgres") record("postgres up");
else if (args.includes("up") && args.at(-1) === "app") {
  record("app up entered");
  const finish = () => { writeFileSync(MOCK_STATE, "running"); record("app up acknowledged"); };
  if (MOCK_MODE === "slow") setTimeout(finish, 1900);
  else if (MOCK_MODE === "restart-cancel") setTimeout(finish, 1100);
  else if (MOCK_MODE === "stalled") { writeFileSync(MOCK_STATE, "running"); setTimeout(record, 3000, "late completion"); }
  else if (MOCK_MODE === "client-first") record("client returned before daemon acknowledgement");
  else if (MOCK_MODE === "restart-client-failure") process.exitCode = 9;
  else finish();
} else if (args.includes("stop")) {
  record("app stop");
  writeFileSync(MOCK_STATE, "exited");
} else process.exitCode = 9;
`,
    { mode: 0o700 },
  );
  function call(command, mode = "", soft = 3000, hard = 5000, expected = []) {
    const child = spawn(
      process.execPath,
      [launcher, command, String(soft), String(hard), ...expected],
      {
        cwd: dir,
        env: { ...env, MOCK_MODE: mode },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (data) => {
      stdout += data;
    });
    child.stderr.on("data", (data) => {
      stderr += data;
    });
    const finished = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, stdout, stderr }));
    });
    return { child, finished };
  }
  async function entered() {
    for (let attempt = 0; attempt < 125; attempt++) {
      if ((await readFile(trace, "utf8")).includes("app up entered")) return;
      await delay(20);
    }
    assert.fail("The mock app stage was not entered");
  }
  async function expectedRestart() {
    await writeFile(state, "running");
    const result = await call("ci:restart-identity").finished;
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout).identitySha256;
  }
  return { call, entered, trace, lock, state, expectedRestart };
}

test(
  "CLI observes the same app and PostgreSQL identities twice under one operator lock",
  { timeout: 6000, skip: process.platform !== "linux" },
  async (t) => {
    const f = await fixture(t);
    await writeFile(f.state, "running");
    const result = await f.call("ci:restart-identity").finished;
    assert.equal(result.code, 0, result.stderr);
    const project = "cloudmarkup-ci-lifecycle";
    const { identitySha256, state, outcome, ...snapshot } = JSON.parse(
      result.stdout,
    );
    assert.equal(state, "observed");
    assert.equal(outcome, "completed");
    assert.equal(
      identitySha256,
      createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"),
    );
    assert.deepEqual(snapshot, {
      project,
      services: [
        {
          service: "app",
          containerId: "a".repeat(64),
          imageId: "sha256:" + "d".repeat(64),
          startedAt: "2026-12-20T00:00:00.123456780Z",
          volume: project + "_objects",
        },
        {
          service: "postgres",
          containerId: "b".repeat(64),
          imageId: "sha256:" + "e".repeat(64),
          startedAt: "2026-12-20T00:00:00.123456780Z",
          volume: project + "_postgres-data",
        },
      ],
    });
    assert.equal(
      await readFile(f.trace, "utf8"),
      "observe app\nobserve postgres\nobserve app\nobserve postgres\n",
    );
    await assert.rejects(readFile(f.lock), { code: "ENOENT" });
  },
);

test(
  "CLI preserves evidence and refuses an unconfirmed restart identity without stopping either service",
  { timeout: 12000, skip: process.platform !== "linux" },
  async (t) => {
    for (const mode of [
      "replacement",
      "image",
      "project",
      "role",
      "generation",
      "unknown",
      "volume",
      "missing-pg-health",
      "unhealthy-pg",
    ]) {
      const f = await fixture(t);
      await writeFile(f.state, "running");
      const result = await f.call("ci:restart-identity", mode).finished;
      assert.equal(result.code, 1, mode);
      assert.equal(result.stdout, "", mode);
      assert.match(
        result.stderr,
        /unconfirmed \(restart identity, failed\)/u,
        mode,
      );
      const [, terminal] = (await readFile(f.lock, "utf8")).trim().split("\n");
      assert.deepEqual(
        JSON.parse(terminal),
        {
          state: "inconclusive",
          phase: "restart identity",
          outcome: "failed",
        },
        mode,
      );
      assert.equal((await f.call("ci:stop").finished).code, 1, mode);
      assert.equal(await readFile(f.state, "utf8"), "running", mode);
      assert.equal(
        await readFile(f.trace, "utf8"),
        "observe app\nobserve postgres\nobserve app\nobserve postgres\n",
        mode,
      );
    }
  },
);

test(
  "CI restart observes reused and replaced services and checks both new cgroups",
  { timeout: 10000, skip: process.platform !== "linux" },
  async (t) => {
    for (const replaces of [false, true]) {
      const f = await fixture(t);
      const expected = await f.expectedRestart();
      const mode = replaces ? "restart-replace" : "restart-reuse";
      const result = await f.call("ci:restart", mode, 5000, 7000, [expected])
        .finished;
      assert.equal(result.code, 0, result.stderr);
      const { state, outcome, needsStop, before, after, resources } =
        JSON.parse(result.stdout);
      assert.deepEqual(
        { state, outcome, needsStop },
        {
          state: "settled",
          outcome: "completed",
          needsStop: true,
        },
      );
      assert.equal(
        createHash("sha256").update(JSON.stringify(before)).digest("hex"),
        expected,
      );
      assert.deepEqual(
        after.services.map(({ containerId, startedAt }) => [
          containerId,
          startedAt,
        ]),
        [
          [(replaces ? "1" : "a").repeat(64), "2026-12-20T00:00:00.123456781Z"],
          [
            (replaces ? "2" : "b").repeat(64),
            "2026-12-20T00:00:00.12345678" + (replaces ? "1Z" : "0Z"),
          ],
        ],
      );
      assert.deepEqual(
        resources.map(({ service, containerId }) => [service, containerId]),
        after.services.map(({ service, containerId }) => [
          service,
          containerId,
        ]),
      );
      const trace = await readFile(f.trace, "utf8");
      assert.match(
        trace,
        /app stop\nobserve app\nobserve postgres\npostgres up\napp up entered\napp up acknowledged\nobserve app\nobserve postgres\ncgroup app\ncgroup postgres\nobserve app\nobserve postgres\n$/u,
      );
      await assert.rejects(readFile(f.lock), { code: "ENOENT" });
    }
  },
);

test(
  "CI restart retains its lock when the expected identity, drain, startup or cgroups fail",
  { timeout: 18000, skip: process.platform !== "linux" },
  async (t) => {
    const observation = await fixture(t);
    const expected = await observation.expectedRestart();
    for (const [scenario, phase, lastAction] of [
      ["mismatch", "restart preflight", "none"],
      ["unclean", "restart drain", "app stop"],
      ["pg-drift", "restart drain", "app stop"],
      ["client-failure", "up app", "app up entered"],
      ["stale", "restart start", "app up acknowledged"],
      ["retag", "restart start", "app up acknowledged"],
      ["wrong-mount", "restart start", "app up acknowledged"],
      ["limits", "restart resource check", "cgroup postgres"],
      ["probe-drift", "restart resource check", "cgroup postgres"],
    ]) {
      const f = await fixture(t);
      await writeFile(f.state, "running");
      const result = await f.call(
        "ci:restart",
        "restart-" + scenario,
        5000,
        7000,
        [scenario === "mismatch" ? "0".repeat(64) : expected],
      ).finished;
      assert.equal(result.code, 1, scenario);
      assert.equal(result.stdout, "", scenario);
      const [owner, terminal] = (await readFile(f.lock, "utf8"))
        .trim()
        .split("\n");
      assert.match(owner, /^[1-9]\d*$/u);
      assert.deepEqual(
        JSON.parse(terminal),
        {
          state: "inconclusive",
          phase,
          outcome: "failed",
        },
        scenario,
      );
      assert.equal((await f.call("ci:stop").finished).code, 1, scenario);
      const trace = (await readFile(f.trace, "utf8")).trim().split("\n");
      assert.equal(
        trace.filter((line) => !line.startsWith("observe ")).at(-1) ?? "none",
        lastAction,
        scenario,
      );
    }
  },
);

test(
  "CI restart keeps the lock across cancellation and refuses a concurrent stop during startup",
  { timeout: 8000, skip: process.platform !== "linux" },
  async (t) => {
    const f = await fixture(t);
    const expected = await f.expectedRestart();
    const restart = f.call("ci:restart", "restart-cancel", 5000, 7000, [
      expected,
    ]);
    await f.entered();
    assert.equal(
      (await readFile(f.lock, "utf8")).trim(),
      String(restart.child.pid),
    );
    restart.child.kill("SIGTERM");
    assert.equal((await f.call("ci:stop").finished).code, 1);
    const result = await restart.finished;
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const [, terminal] = (await readFile(f.lock, "utf8")).trim().split("\n");
    assert.deepEqual(JSON.parse(terminal), {
      state: "inconclusive",
      phase: "restart resource check",
      outcome: "cancelled",
    });
    const trace = await readFile(f.trace, "utf8");
    assert.match(trace, /app up acknowledged/u);
    assert.doesNotMatch(trace, /cgroup/u);
  },
);

test(
  "CI final stop drains only the observed app and PostgreSQL generations",
  { timeout: 8000, skip: process.platform !== "linux" },
  async (t) => {
    for (const matches of [true, false]) {
      const f = await fixture(t);
      const expected = await f.expectedRestart();
      const result = await f.call("ci:stop", "restart-reuse", 5000, 7000, [
        matches ? expected : "0".repeat(64),
      ]).finished;
      assert.equal(result.code, matches ? 0 : 1, result.stderr);
      if (matches) {
        assert.deepEqual(JSON.parse(result.stdout), {
          state: "settled",
          outcome: "completed",
          needsStop: false,
          identitySha256: expected,
        });
        await assert.rejects(readFile(f.lock), { code: "ENOENT" });
      } else {
        assert.equal(result.stdout, "");
        const [, terminal] = (await readFile(f.lock, "utf8"))
          .trim()
          .split("\n");
        assert.deepEqual(JSON.parse(terminal), {
          state: "inconclusive",
          phase: "drain",
          outcome: "failed",
        });
        assert.doesNotMatch(await readFile(f.trace, "utf8"), /app stop/u);
      }
      assert.equal(
        await readFile(f.state, "utf8"),
        matches ? "exited" : "running",
      );
    }
  },
);

test(
  "CLI releases a settled partial start that never created the app",
  { timeout: 8000, skip: process.platform !== "linux" },
  async (t) => {
    const f = await fixture(t);
    const result = await f.call("ci:start", "partial").finished;
    assert.equal(result.code, 1);
    assert.deepEqual(JSON.parse(result.stdout), {
      state: "settled",
      outcome: "failed",
      needsStop: false,
    });
    await assert.rejects(readFile(f.lock), { code: "ENOENT" });
    assert.equal((await readFile(f.trace, "utf8")).trim(), "postgres up");
  },
);

test(
  "CLI awaits settlement after a soft timeout and excludes concurrent stop",
  { timeout: 9000, skip: process.platform !== "linux" },
  async (t) => {
    const f = await fixture(t);
    const first = f.call("ci:start", "slow", 1500, 3600);
    await f.entered();
    assert.equal((await f.call("ci:stop").finished).code, 1);
    const result = await first.finished;
    assert.equal(result.code, 1);
    assert.deepEqual(JSON.parse(result.stdout), {
      state: "settled",
      outcome: "timed-out",
      needsStop: true,
    });
    await assert.rejects(readFile(f.lock), { code: "ENOENT" });
    assert.equal((await f.call("ci:stop").finished).code, 0);
    assert.deepEqual((await readFile(f.trace, "utf8")).trim().split("\n"), [
      "postgres up",
      "app up entered",
      "app up acknowledged",
      "app stop",
    ]);
  },
);

test(
  "CLI permits guarded drain only after a partial running app is observed and ownership released",
  { timeout: 8000, skip: process.platform !== "linux" },
  async (t) => {
    const f = await fixture(t);
    const result = await f.call("ci:start", "partial-running").finished;
    assert.equal(result.code, 1);
    assert.deepEqual(JSON.parse(result.stdout), {
      state: "settled",
      outcome: "failed",
      needsStop: true,
    });
    await assert.rejects(readFile(f.lock), { code: "ENOENT" });
    assert.equal((await f.call("ci:stop").finished).code, 0);
    assert.match(
      await readFile(f.trace, "utf8"),
      /missed app inspect\napp stop\n$/u,
    );
  },
);

test(
  "CLI distinguishes cancellation from timeout after a confirmed startup",
  { timeout: 8000, skip: process.platform !== "linux" },
  async (t) => {
    const f = await fixture(t);
    const pending = f.call("ci:start", "slow");
    await f.entered();
    pending.child.kill("SIGTERM");
    const result = await pending.finished;
    assert.equal(result.code, 1);
    assert.deepEqual(JSON.parse(result.stdout), {
      state: "settled",
      outcome: "cancelled",
      needsStop: true,
    });
    await assert.rejects(readFile(f.lock), { code: "ENOENT" });
  },
);

test(
  "CLI retains the lock for an unsettled mutation or unconfirmed drain",
  { timeout: 10000, skip: process.platform !== "linux" },
  async (t) => {
    for (const mode of ["stalled", "unclean"]) {
      const f = await fixture(t);
      if (mode === "unclean") await writeFile(f.state, "running");
      const result = await f.call(
        mode === "stalled" ? "ci:start" : "ci:stop",
        mode,
        1500,
        2200,
      ).finished;
      assert.equal(result.code, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /settlement unconfirmed/u);
      const [, terminal] = (await readFile(f.lock, "utf8")).trim().split("\n");
      assert.deepEqual(
        JSON.parse(terminal),
        mode === "stalled"
          ? { state: "inconclusive", phase: "up app", outcome: "timed-out" }
          : { state: "inconclusive", phase: "drain", outcome: "failed" },
      );
      assert.equal((await f.call("ci:stop").finished).code, 1);
    }
  },
);

test(
  "CLI retains the lock when a successful client exit precedes independent mutation acknowledgement",
  { timeout: 8000, skip: process.platform !== "linux" },
  async (t) => {
    const f = await fixture(t);
    const release = f.state + ".release";
    // An independent, bounded mock daemon can acknowledge the mutation after
    // its mock Docker client has exited and the launcher has inspected state.
    const daemon = spawn(
      process.execPath,
      [
        "--eval",
        `
    const { existsSync, writeFileSync } = require("node:fs");
    const [release, state] = process.argv.slice(1);
    const timer = setInterval(() => {
      if (!existsSync(release)) return;
      writeFileSync(state, "running");
      clearTimeout(limit);
      clearInterval(timer);
    }, 10);
    const limit = setTimeout(() => {
      clearInterval(timer);
      process.exitCode = 1;
    }, 5000);
  `,
        release,
        f.state,
      ],
      { stdio: "ignore" },
    );
    const closed = once(daemon, "close");
    t.after(() => {
      if (daemon.exitCode === null && daemon.signalCode === null)
        daemon.kill("SIGTERM");
    });
    const result = await f.call("ci:start", "client-first").finished;
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(
      await readFile(f.trace, "utf8"),
      /client returned before daemon acknowledgement/u,
    );
    await assert.rejects(readFile(f.state), { code: "ENOENT" });
    await writeFile(release, "");
    assert.deepEqual(await closed, [0, null]);
    assert.equal(await readFile(f.state, "utf8"), "running");
    assert.match(
      await readFile(f.lock, "utf8"),
      /"phase":"start observation"/u,
    );
    assert.equal((await f.call("ci:stop").finished).code, 1);
    assert.doesNotMatch(await readFile(f.trace, "utf8"), /app stop/u);
  },
);
