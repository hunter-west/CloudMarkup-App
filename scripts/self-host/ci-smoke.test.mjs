import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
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

async function fixture(t, mode) {
  const dir = await mkdtemp(join(tmpdir(), "cloudmarkup-smoke-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  const scripts = join(repo, "scripts/self-host");
  const playwright = join(repo, "node_modules/@playwright/test");
  await mkdir(scripts, { recursive: true });
  await mkdir(playwright, { recursive: true });
  for (const name of ["ci-smoke.mjs", ".env.example", "runtime.example.json"])
    await copyFile(new URL("./" + name, import.meta.url), join(scripts, name));
  await copyFile(
    new URL("./self-host.mjs", import.meta.url),
    join(scripts, "launcher-api.mjs"),
  );
  const trace = join(dir, "trace");
  await writeFile(trace, "");
  await writeFile(join(dir, "owner-proof.txt"), "x".repeat(43));
  const runtimePath = join(dir, "runtime.json");
  const runtime = JSON.parse(
    await readFile(join(scripts, "runtime.example.json"), "utf8"),
  );
  runtime.adapters.solutionExports = {
    adapterReference: "self-host.solution-exports-v1",
    configurationReference: "operator.exports",
    credentialReferences: [],
  };
  runtime.credentialSources["operator.exports"] = {
    kind: "file",
    path: "/opt/cloudmarkup/export/native-export-settings.json",
  };
  await writeFile(runtimePath, JSON.stringify(runtime));
  const settings = {
    CLOUDMARKUP_SELF_HOST_PROJECT: "cloudmarkup-ci-mock",
    CLOUDMARKUP_SELF_HOST_CI_RESOURCES: "1",
    CLOUDMARKUP_SELF_HOST_IMAGE: "cloudmarkup-ci-mock:local",
    ...Object.fromEntries(
      ["NODE", "GO", "POSTGRES"].map((name) => [
        "CLOUDMARKUP_" + name + "_IMAGE",
        "fixture.invalid/image@sha256:" + "a".repeat(64),
      ]),
    ),
    ...Object.fromEntries(
      [
        "SELF_HOST_CONFIGURATION_SOURCE",
        "POSTGRES_OWNER_PASSWORD_FILE",
        "MIGRATOR_PASSWORD_FILE",
        "OPERATOR_CONFIGURATION_SOURCE",
        "PROVISIONING_CONFIGURATION_SOURCE",
        "OWNER_CONFIGURATION_SOURCE",
      ].map((name) => ["CLOUDMARKUP_" + name, runtimePath]),
    ),
    CLOUDMARKUP_RUNTIME_SECRETS_DIRECTORY: dir,
    CLOUDMARKUP_DATABASE_SECRETS_DIRECTORY: dir,
  };
  const envFile = join(dir, "smoke.env");
  await writeFile(
    envFile,
    Object.entries(settings)
      .map(([key, value]) => key + "=" + JSON.stringify(value))
      .join("\n"),
  );

  // Every subprocess and API in this fixture is local and synthetic. The driver
  // itself, including signal handling and receipt emission, is copied verbatim.
  const mock = join(scripts, "mock.mjs");
  await writeFile(
    mock,
    `
import { appendFileSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
export const origin = ${JSON.stringify(runtime.server.publicOrigin)};
export const mode = ${JSON.stringify(mode)};
export const privateDiagnostic = "mock-exception https://mock.invalid/browser?proof=mock-proof payload=mock-data";
export const mark = (entry) => appendFileSync(${JSON.stringify(trace)}, entry + "\\n");
export const has = (entry) => readFileSync(${JSON.stringify(trace)}, "utf8").split("\\n").includes(entry);
export async function waitFor(entry, attempts = 100) {
  for (let i = 0; i < attempts; i++) {
    if (has(entry)) return;
    await delay(10);
  }
  throw new Error("mock gate did not open");
}
`,
  );
  await writeFile(
    join(scripts, "self-host.mjs"),
    `
import { cli, isMain } from "./launcher-api.mjs";
import { appendFileSync } from "node:fs";
import { origin, mode, mark, has, waitFor } from "./mock.mjs";
export * from "./launcher-api.mjs";
import { ciIdentityHash } from "./launcher-api.mjs";
const identity = (after) => ({
  project: "cloudmarkup-ci-mock",
  services:["app", "postgres"].map((service, index) => ({
    service,
    containerId:(after && index === 0 ? "c" : index === 0 ? "a" : "b").repeat(64),
    imageId:"sha256:" + (index === 0 ? "d" : "e").repeat(64),
    startedAt:"2026-12-20T00:00:00.00000000" + (after && index === 0 ? "1Z" : "0Z"),
    volume:"cloudmarkup-ci-mock_" + (index === 0 ? "objects" : "postgres-data"),
  })),
});
const resources = ({services}) => services.map(({service, containerId}, index) => ({
  service, containerId, memoryBytes:(2-index)*1073741824,
  nanoCpus:(2-index)*1000000000, cpuMax:(2-index)*100000 + " 100000",
}));
const receipt = (needsStop, details) => console.log(JSON.stringify({
  state:"settled", outcome:"completed", needsStop, ...details,
}));
if (isMain(import.meta.url)) void cli(async () => {
  switch (process.argv[2]) {
    case "ci:start": mark("start"); receipt(true); break;
    case "ci:verify-resources":
      console.log(JSON.stringify(resources(identity(false))));
      break;
    case "ci:restart-identity": {
      mark("initial identity");
      const before = identity(false);
      console.log(JSON.stringify({state:"observed", outcome:"completed", ...before, identitySha256:ciIdentityHash(before)}));
      break;
    }
    case "ci:restart": {
      if (process.argv[5] !== ciIdentityHash(identity(false))) throw new Error("wrong restart identity");
      if (mode === "restart-cancel") {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 3000);
          process.once("SIGTERM", () => {
            mark("restart caller cancellation");
            clearTimeout(timer);
            resolve();
          });
          mark("guarded restart");
        });
        process.exitCode = 1;
        break;
      }
      mark("guarded restart");
      if (mode === "restart-ambiguous") process.exitCode = 1;
      else {
        const before = identity(false), after = identity(mode !== "restart-stale");
        const limits = resources(after);
        if (mode === "restart-limits") limits[1].cpuMax = "200000 100000";
        receipt(true, {before, after, resources:limits});
        if (mode === "restart-nonzero") process.exitCode = 1;
      }
      break;
    }
    case "transport":
      if (mode === "listener-failure") break;
      await new Promise((resolve, reject) => {
        const keep = setInterval(() => {}, 10000);
        process.once("SIGTERM", async () => {
          mark("transport close");
          try {
            if (mode === "cancel-transport") await waitFor("caller signal");
            if (mode === "reserve") await waitFor("work expiry");
            if (mode === "restart-reserve" && has("fresh login")) {
              mark("closing reopened transport");
              await waitFor("work expiry");
            }
            if (mode === "nonzero" || mode === "both" || mode === "restart-disposal") process.exitCode = 7;
            if (mode === "signal") process.kill(process.pid, "SIGTERM");
            resolve();
          } catch (error) { reject(error); }
          finally { clearInterval(keep); }
        });
        console.log("Loopback transport listening at " + origin + ". Synthetic ready.");
      });
      break;
    case "ci:stop":
      mark("guarded stop");
      if (mode === "cancel-stop") await waitFor("caller signal");
      if (mode === "both" || mode === "restart-cleanup") process.exitCode = 1;
      else {
        const expected = mode.startsWith("restart-") ? ciIdentityHash(identity(mode !== "restart-disposal")) : undefined;
        if (process.argv[5] !== expected) throw new Error("wrong final drain identity");
        if (mode === "restart-checkout") appendFileSync(new URL("./runtime.example.json", import.meta.url), "\\n");
        receipt(false, {identitySha256:expected});
      }
      break;
    default: throw new Error("unexpected launcher command");
  }
});
`,
  );
  await writeFile(
    join(scripts, "preload.mjs"),
    `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { origin, mode, mark, has, waitFor, privateDiagnostic } from "./mock.mjs";
globalThis.fetch = async (url) => {
  if (url !== origin + "/ready") throw new Error("unexpected fetch");
  return {ok:true};
};
if (mode === "scratch-disposal" || mode === "export-disposal") {
  const remove = fs.promises.rm;
  fs.promises.rm = (path, options) => {
    if (path.startsWith(join(process.env.TMPDIR, "cloudmarkup-ci-smoke-"))) {
      mark("mock scratch disposal failed");
      throw new Error(privateDiagnostic);
    }
    return remove(path, options);
  };
  syncBuiltinESMExports();
}
process.on("SIGTERM", () => mark("caller signal"));
if (mode === "reserve" || mode === "restart-reserve") {
  const now = Date.now.bind(Date);
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  const entered = Number(process.argv[3]) - 180000;
  Date.now = () => has("work expiry") ? entered + 1000 : now();
  AbortSignal.timeout = (ms) => {
    if (ms <= 165000) return realTimeout(ms);
    const work = new AbortController();
    void waitFor(mode === "reserve" ? "transport close" : "closing reopened transport", 300).then(() => {
      mark("work expiry");
      work.abort(new DOMException("synthetic work expiry", "TimeoutError"));
    });
    return work.signal;
  };
}
`,
  );
  await writeFile(
    join(playwright, "package.json"),
    '{"type":"module","exports":"./index.mjs"}',
  );
  await writeFile(
    join(playwright, "index.mjs"),
    `
import { writeFile } from "node:fs/promises";
import { origin, mark, has, mode, privateDiagnostic } from "../../../scripts/self-host/mock.mjs";
import { SelfHostError } from "../../../scripts/self-host/self-host.mjs";
if (mode === "chromium-import") throw new SelfHostError(privateDiagnostic);
const archiveDigest = "sha256:" + "a".repeat(64);
const manifestDigest = "sha256:" + "b".repeat(64);
const projectPath = "/organizations/org_local_owner/projects/mock";
function openPage() {
const reopened = has("guarded restart");
const artifact = {
  id:"solutionartifact_mock", projectId:"mock", solutionRevisionId:"revision_mock", jobId:"job_mock",
  archiveFileName:"mock.zip", digest:archiveDigest,
  manifestDigest:reopened && mode === "restart-manifest" ? archiveDigest : manifestDigest,
  sizeBytes:1, fileCount:2,
};
const root = "/api/v1/projects/mock/solution-export-artifacts/" + artifact.id;
const grantId = reopened && mode !== "restart-reused-grant" ? "grant_2" : "grant_1";
const grant = {...artifact, id:grantId, artifactId:artifact.id, fileName:artifact.archiveFileName,
  url:root.slice(4)+"/download-grants/"+grantId+"/content"};
const reply = (path, method, data, status=200) => ({
  url: () => origin + path, request: () => ({method:() => method}),
  json: async () => ({data}), status:() => status, ok:() => true,
  headers:() => ({"content-type":"application/zip"}),
});
const responses = [
  reply("/api/auth/local-owner/v1/exchange","POST",{}),
  ...(reopened ? [reply("/api/v1/projects/mock/solution-export-jobs/job_mock","GET",{
    id:"job_mock", projectId:"mock", state:"succeeded", solutionRevision:{solutionRevisionId:"revision_mock"},
    artifact:{artifactId:artifact.id, digest:mode === "restart-job" ? manifestDigest : archiveDigest, manifestDigest},
  })] : []),
  reply(root,"GET",artifact),
  reply(root+"/download-grants","POST",grant,201),
  reply("/api"+grant.url,"GET",null),
];
let pathname = projectPath + "/editor";
const locator = (name) => ({
  click() {
    if(name === "Sign in locally") mark(reopened ? "fresh login" : "initial login");
    if(name === "Create project" && mode === "project-setup") throw new SelfHostError(privateDiagnostic);
    if(name === "Open read-only Solution Revision") pathname = projectPath + "/revisions/revision_mock";
    if(name === "Generate export") {
      if (mode === "export-disposal") throw new SelfHostError(privateDiagnostic);
      if (reopened) throw new Error("unexpected regeneration");
      pathname = projectPath + "/exports/job_mock";
    }
    if (name === "Download ZIP" && mode === "grant-download") throw new SelfHostError(privateDiagnostic);
  },
  fill(){}, press(){}, selectOption(){},
  isVisible(){ return name === "Search services" || name === "Issues workspace"; },
  getByRole(_, options){ return locator(options.name); },
  getByText:locator, or: () => locator(), first: () => locator(),
});
const page = {
  ...locator(), goto(url){
    if (mode === "sign-in") throw new SelfHostError(privateDiagnostic);
    const target = new URL(url);
    if (target.pathname !== "/sign-in" ||
        target.searchParams.get("returnTo") !== (reopened ? projectPath + "/exports/job_mock" : "/organizations/org_local_owner/projects/new"))
      throw new Error("unexpected authentication destination");
    if (reopened) pathname = projectPath + "/exports/job_mock";
  }, locator, getByTestId:locator, getByLabel:locator,
  url:() => origin + pathname, setDefaultTimeout(){}, keyboard:{press(){}},
  async waitForResponse(predicate) {
    const next = responses.shift();
    if (!predicate(next)) throw new Error("unexpected browser response");
    return next;
  },
  async waitForEvent() {
    return {suggestedFilename:() => "mock.zip", saveAs(path){
      return writeFile(path, reopened && mode === "restart-bytes" ? "y" : "x");
    }};
  },
};
return page;
}
export const expect = () => ({toBeVisible(){}, toHaveURL(){}, toHaveCount(){}, toContainText(){}});
export const chromium = {async launch() {
  if (mode === "chromium-launch") throw new SelfHostError(privateDiagnostic);
  const page = openPage();
  return {async newContext() {return {route(){}, newPage:async () => page};},
    async close() {
      if (mode === "browser-disposal" || mode === "export-disposal") {
        mark("mock browser disposal failed");
        throw new SelfHostError(privateDiagnostic);
      }
      mark("mock browser closed");
    }};
}};
`,
  );
  await writeFile(
    join(dir, "python3"),
    `#!${process.execPath}
const fs = require("node:fs");
const dir = process.argv.at(-1);
if (${JSON.stringify(mode)} === "zip-verification") {
  console.error("mock-exception https://mock.invalid/zip?proof=mock-proof payload=mock-data");
  process.exit(1);
}
fs.appendFileSync(${JSON.stringify(trace)}, "verified mock archive\\n");
const artifact = JSON.parse(fs.readFileSync(dir+"/artifact.json"));
console.log(JSON.stringify({archiveSha256:artifact.digest, manifestSha256:artifact.manifestDigest,
  sizeBytes:artifact.sizeBytes, fileCount:artifact.fileCount, solutionRevisionId:artifact.solutionRevisionId}));
`,
    { mode: 0o700 },
  );
  const git = (args) =>
    execFileSync("git", args, {
      cwd: repo,
      env: { PATH: process.env.PATH },
      encoding: "utf8",
    }).trim();
  git(["init", "--quiet", "--template="]);
  git(["add", "-f", "--", "scripts", "node_modules"]);
  git([
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "user.name=Smoke Fixture",
    "commit",
    "--quiet",
    "-m",
    "Synthetic smoke driver fixture",
  ]);
  const source = git(["rev-parse", "HEAD"]);
  await writeFile(
    join(dir, "git"),
    `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const allowed = args[0] === "--no-optional-locks" && ["rev-parse", "status"].includes(args[1]);
if (!allowed) process.exitCode = 9;
else process.exitCode = spawnSync("git", args, {
  cwd: process.cwd(), env:{PATH:${JSON.stringify(process.env.PATH)}}, stdio:"inherit",
}).status ?? 9;
`,
    { mode: 0o700 },
  );
  const restart = mode.startsWith("restart-");
  const child = spawn(
    process.execPath,
    [
      "--import",
      join(scripts, "preload.mjs"),
      join(scripts, "ci-smoke.mjs"),
      envFile,
      String(Date.now() + 420_000),
      ...(restart ? ["--restart"] : []),
    ],
    {
      env: {
        PATH: dir,
        TMPDIR: dir,
        ...(restart && {
          CI: "true",
          GITHUB_ACTIONS: "true",
          GITHUB_RUN_ID: "12345",
          GITHUB_RUN_ATTEMPT: "2",
          GITHUB_SHA: "0".repeat(40),
        }),
      },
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
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
  });
  async function cancelDuring(phase) {
    for (let i = 0; i < 150; i++) {
      if ((await readFile(trace, "utf8")).split("\n").includes(phase)) {
        child.kill("SIGTERM");
        return;
      }
      await delay(10);
    }
    assert.fail("The CLI did not enter " + phase);
  }
  return { finished, cancelDuring, trace, source };
}

test(
  "smoke CLI requires successful transport exit and independently drains the app",
  { timeout: 10000, skip: process.platform !== "linux" },
  async (t) => {
    for (const [mode, failure] of [
      ["clean", null],
      ["nonzero", /transport exit code 7/u],
      ["signal", /transport signal SIGTERM/u],
      ["both", /transport exit code 7.*CI stop did not confirm settlement/u],
    ]) {
      const f = await fixture(t, mode);
      const result = await f.finished;
      assert.match(
        await readFile(f.trace, "utf8"),
        /verified mock archive\ntransport close\nguarded stop\n$/u,
      );
      if (failure) {
        assert.equal(result.code, 1);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, failure);
      } else {
        assert.equal(result.code, 0);
        assert.equal(
          JSON.parse(result.stdout).archive.archiveSha256,
          "sha256:" + "a".repeat(64),
        );
      }
    }
  },
);

test(
  "smoke CLI reports the first journey failure and independent redacted disposal",
  { timeout: 12000, skip: process.platform !== "linux" },
  async (t) => {
    for (const [mode, journeyStage, initialBrowser, scratchCleanup] of [
      ["listener-failure", "listener", "not-started", "completed"],
      ["chromium-import", "chromium-import", "not-started", "completed"],
      ["chromium-launch", "chromium-launch", "unconfirmed", "completed"],
      ["sign-in", "sign-in", "completed", "completed"],
      ["project-setup", "project-setup", "completed", "completed"],
      ["export-disposal", "export-worker", "unconfirmed", "unconfirmed"],
      ["grant-download", "grant-download", "completed", "completed"],
      ["browser-disposal", "browser-disposal", "unconfirmed", "completed"],
      ["zip-verification", "zip-verification", "completed", "completed"],
      ["scratch-disposal", "scratch-disposal", "completed", "unconfirmed"],
    ]) {
      const f = await fixture(t, mode);
      const result = await f.finished;
      assert.equal(result.code, 1, mode);
      assert.equal(result.stdout, "", mode);
      assert.deepEqual(
        JSON.parse(result.stderr.split("\n")[0]),
        {
          state: "failed",
          source: { commit: f.source },
          phase:
            mode === "scratch-disposal" ? "final cleanup" : "initial export",
          journeyStage,
          cleanup: "completed",
          initialTransport: "completed",
          reopenedTransport: "not-started",
          initialBrowser,
          reopenedBrowser: "not-started",
          scratchCleanup,
          cancelled: false,
        },
        mode,
      );
      assert.doesNotMatch(
        result.stderr,
        /mock-exception|https?:\/\/|mock-proof|mock-data|owner-proof|grant_[12]|\bat\s.*\.mjs/u,
        mode,
      );
      const trace = await readFile(f.trace, "utf8");
      assert.match(trace, /guarded stop\n/u, mode);
      if (mode === "export-disposal") {
        assert.match(
          trace,
          /mock browser disposal failed\ntransport close\nguarded stop\nmock scratch disposal failed\n$/u,
        );
        assert.match(result.stderr, /The loopback Chromium journey failed\./u);
      }
    }
  },
);

test(
  "smoke CLI refuses success on caller cancellation during either cleanup phase",
  { timeout: 10000, skip: process.platform !== "linux" },
  async (t) => {
    for (const [mode, phase] of [
      ["cancel-transport", "transport close"],
      ["cancel-stop", "guarded stop"],
    ]) {
      const f = await fixture(t, mode);
      await f.cancelDuring(phase);
      const result = await f.finished;
      assert.equal(result.code, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /cancelled by the caller/u);
      assert.match(
        await readFile(f.trace, "utf8"),
        /verified mock archive\n[\s\S]*guarded stop\n/u,
      );
    }
  },
);

test(
  "smoke CLI can finish confirmed cleanup in the work-expiry reserve",
  { timeout: 6000, skip: process.platform !== "linux" },
  async (t) => {
    const f = await fixture(t, "reserve");
    const result = await f.finished;
    assert.equal(result.code, 0, result.stderr);
    assert.equal(
      JSON.parse(result.stdout).archive.archiveSha256,
      "sha256:" + "a".repeat(64),
    );
    assert.match(
      await readFile(f.trace, "utf8"),
      /transport close\nwork expiry\nguarded stop\n$/u,
    );
  },
);

test(
  "restart smoke closes the first transport, signs in again and reports checkout-bound cleanup",
  { timeout: 8000, skip: process.platform !== "linux" },
  async (t) => {
    const f = await fixture(t, "restart-reserve");
    const result = await f.finished;
    assert.equal(result.code, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.deepEqual(report.source, {
      commit: f.source,
      githubRunId: "12345",
      githubRunAttempt: "2",
    });
    assert.equal(report.cleanup, "completed");
    assert.equal(report.initialBrowser, "completed");
    assert.equal(report.reopenedBrowser, "completed");
    assert.equal(report.scratchCleanup, "completed");
    assert.equal(report.initialTransport, "completed");
    assert.equal(report.reopenedTransport, "completed");
    assert.equal(report.archive.artifactId, "solutionartifact_mock");
    assert.equal(report.restart.redownloadMatched, true);
    assert.equal(report.restart.after.services[0].containerId, "c".repeat(64));
    assert.doesNotMatch(result.stdout, /grant_[12]|owner-proof/u);
    assert.match(
      await readFile(f.trace, "utf8"),
      /initial login\nmock browser closed\nverified mock archive\ntransport close\nguarded restart\nfresh login\nmock browser closed\nverified mock archive\ntransport close\nclosing reopened transport\nwork expiry\nguarded stop\n$/u,
    );
  },
);

test(
  "restart smoke withholds redownload and leaves an unsettled restart for reconciliation",
  { timeout: 12000, skip: process.platform !== "linux" },
  async (t) => {
    for (const [mode, cleanup] of [
      ["restart-disposal", "completed"],
      ["restart-ambiguous", "withheld"],
      ["restart-cancel", "withheld"],
      ["restart-nonzero", "withheld"],
      ["restart-stale", "withheld"],
      ["restart-limits", "withheld"],
    ]) {
      const f = await fixture(t, mode);
      if (mode === "restart-cancel") await f.cancelDuring("guarded restart");
      const result = await f.finished;
      assert.equal(result.code, 1, mode);
      assert.equal(result.stdout, "", mode);
      const redacted = JSON.parse(result.stderr.split("\n")[0]);
      assert.equal(redacted.cleanup, cleanup, mode);
      assert.equal(redacted.source.commit, f.source, mode);
      assert.equal(redacted.cancelled, mode === "restart-cancel", mode);
      assert.equal(redacted.reopenedTransport, "not-started", mode);
      assert.doesNotMatch(result.stderr, /grant_[12]|owner-proof/u);
      const trace = await readFile(f.trace, "utf8");
      assert.doesNotMatch(trace, /fresh login/u, mode);
      if (mode === "restart-cancel")
        assert.match(trace, /restart caller cancellation/u);
      assert.equal(
        trace.includes("guarded restart"),
        cleanup === "withheld",
        mode,
      );
      assert.equal(
        trace.includes("guarded stop"),
        cleanup === "completed",
        mode,
      );
    }
  },
);

test(
  "restart smoke refuses changed persistence, grant, bytes, cleanup or checkout",
  { timeout: 12000, skip: process.platform !== "linux" },
  async (t) => {
    for (const [mode, phase, cleanup] of [
      ["restart-job", "redownload", "completed"],
      ["restart-manifest", "redownload", "completed"],
      ["restart-reused-grant", "redownload", "completed"],
      ["restart-bytes", "redownload", "completed"],
      ["restart-cleanup", "final cleanup", "unconfirmed"],
      ["restart-checkout", "checkout recheck", "completed"],
    ]) {
      const f = await fixture(t, mode);
      const result = await f.finished;
      assert.equal(result.code, 1, mode);
      assert.equal(result.stdout, "", mode);
      const redacted = JSON.parse(result.stderr.split("\n")[0]);
      assert.equal(redacted.phase, phase, mode);
      assert.equal(redacted.cleanup, cleanup, mode);
      assert.equal(redacted.source.commit, f.source, mode);
      assert.doesNotMatch(result.stderr, /grant_[12]|owner-proof/u);
      assert.match(
        await readFile(f.trace, "utf8"),
        /fresh login\n[\s\S]*transport close\nguarded stop\n$/u,
      );
    }
  },
);
