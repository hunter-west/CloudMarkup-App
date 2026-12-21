import { execFile, spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual, parseEnv, promisify } from "node:util";

import {
  assertCiRestartTransition,
  ciIdentityHash,
  cli,
  fail,
  isMain,
  outsideRepository,
  privateFile,
  root,
  SelfHostError,
  transportTarget,
  validateImagePins,
  validatePrivateLocations,
} from "./self-host.mjs";

const run = promisify(execFile);
const launcher = join(root, "scripts/self-host/self-host.mjs");
const example = join(root, "scripts/self-host/runtime.example.json");
const projectRoot = "/organizations/org_local_owner/projects/";
const projectPage = projectRoot + "new";
const selector = /^[A-Za-z0-9_-]{1,128}$/u;
const hash = /^[a-f0-9]{64}$/u;
const digest = /^sha256:[a-f0-9]{64}$/u;
const artifactRoot = (projectId) =>
  "/api/v1/projects/" + projectId + "/solution-export-artifacts/";

async function fixture(path) {
  await outsideRepository(path);
  const settings = parseEnv(await readFile(await privateFile(path), "utf8"));
  const exampleEnv = parseEnv(
    await readFile(join(root, "scripts/self-host/.env.example"), "utf8"),
  );
  if (
    Object.keys(settings).some(
      (key) =>
        !(
          Object.hasOwn(exampleEnv, key) ||
          key === "CLOUDMARKUP_SELF_HOST_CI_RESOURCES"
        ),
    ) ||
    settings.CLOUDMARKUP_SELF_HOST_CI_RESOURCES !== "1" ||
    !/^cloudmarkup-ci-[a-z0-9][a-z0-9-]{0,43}$/u.test(
      settings.CLOUDMARKUP_SELF_HOST_PROJECT ?? "",
    ) ||
    settings.CLOUDMARKUP_SELF_HOST_IMAGE !==
      settings.CLOUDMARKUP_SELF_HOST_PROJECT + ":local"
  )
    fail("An isolated CI project and its own local image tag are required.");
  validateImagePins(settings);
  await validatePrivateLocations(settings);

  const runtime = JSON.parse(
    await readFile(settings.CLOUDMARKUP_SELF_HOST_CONFIGURATION_SOURCE, "utf8"),
  );
  const { publicOrigin } = transportTarget({
    mode: runtime.identity?.mode,
    server: runtime.server,
  });
  const expected = JSON.parse(await readFile(example, "utf8"));
  expected.server.publicOrigin = publicOrigin;
  expected.adapters.solutionExports = {
    adapterReference: "self-host.solution-exports-v1",
    configurationReference: "operator.exports",
    credentialReferences: [],
  };
  expected.credentialSources["operator.exports"] = {
    kind: "file",
    path: "/opt/cloudmarkup/export/native-export-settings.json",
  };
  if (!isDeepStrictEqual(runtime, expected))
    fail(
      "The CI runtime must match the documented infrastructure-only example.",
    );
  const proofPath = join(
    settings.CLOUDMARKUP_RUNTIME_SECRETS_DIRECTORY,
    "owner-proof.txt",
  );
  const proof = await readFile(await privateFile(proofPath), "utf8");
  if (!/^[A-Za-z0-9_-]{43}$/u.test(proof))
    fail("The synthetic owner proof file is invalid.");
  return { settings, publicOrigin, proof };
}

async function browserExport(
  origin,
  proof,
  scratch,
  signal,
  retained,
  progress,
) {
  const browserCleanup = retained ? "reopenedBrowser" : "initialBrowser";
  const enter = (stage) => {
    // The browser can still unwind after the caller observes expiry.
    if (!signal.aborted) progress.journeyStage = stage;
  };
  let browser, expect;
  try {
    enter("chromium-import");
    const playwright = await import("@playwright/test");
    expect = playwright.expect;
    signal.throwIfAborted();
    enter("chromium-launch");
    progress[browserCleanup] = "unconfirmed";
    browser = await playwright.chromium.launch({
      chromiumSandbox: true,
      env: { PATH: process.env.PATH, HOME: scratch },
    });
  } catch {
    fail("The loopback Chromium startup failed.");
  }
  let completed = false;
  let closing;
  const close = () =>
    (closing ??= Promise.resolve().then(() => browser.close()));
  const interrupt = () => {
    void close().catch(() => undefined);
  };
  signal.addEventListener("abort", interrupt, { once: true });
  try {
    signal.throwIfAborted();
    enter("sign-in");
    const context = await browser.newContext({
      acceptDownloads: true,
      serviceWorkers: "block",
      viewport: { width: 1800, height: 1100 },
    });
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin
        ? route.continue()
        : route.abort(),
    );
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    const button = (name) => page.getByRole("button", { name, exact: true });
    const dismiss = async () => {
      for (const name of ["Skip and explore", "Dismiss workspace tour"]) {
        if (await button(name).isVisible()) await button(name).click();
      }
      const walkthrough = page
        .getByTestId("guided-walkthrough")
        .getByRole("button", { name: "Dismiss", exact: true });
      if (await walkthrough.isVisible()) await walkthrough.click();
    };
    const response = (method, matches, timeout = 12_000) =>
      page.waitForResponse(
        (candidate) => {
          const url = new URL(candidate.url());
          return (
            url.origin === origin &&
            candidate.request().method() === method &&
            matches(url.pathname)
          );
        },
        { timeout },
      );
    const signIn = new URL("/sign-in", origin);
    signIn.searchParams.set("returnTo", retained?.exportPath ?? projectPage);
    await page.goto(signIn.href, { waitUntil: "domcontentloaded" });
    await page.getByLabel("Local owner proof", { exact: true }).fill(proof);
    const [exchange, retainedJob, retainedArtifact] = await Promise.all([
      response("POST", (path) =>
        path.endsWith("/auth/local-owner/v1/exchange"),
      ),
      retained &&
        response(
          "GET",
          (path) =>
            path ===
            "/api/v1/projects/" +
              retained.binding.projectId +
              "/solution-export-jobs/" +
              retained.binding.jobId,
        ),
      retained &&
        response(
          "GET",
          (path) =>
            path ===
            artifactRoot(retained.binding.projectId) +
              retained.binding.artifactId,
        ),
      button("Sign in locally").click(),
    ]);
    if (!exchange.ok()) fail("The synthetic owner sign-in failed.");
    let artifactResponse, project, revisionId;
    if (retained) {
      enter("export-worker");
      ({ projectId: project, solutionRevisionId: revisionId } =
        retained.binding);
      if (!retainedJob.ok())
        fail("The persisted export job could not be read.");
      const { data: job } = await retainedJob.json();
      if (
        job?.projectId !== project ||
        job.id !== retained.binding.jobId ||
        job.state !== "succeeded" ||
        job.solutionRevision?.solutionRevisionId !== revisionId ||
        job.artifact?.artifactId !== retained.binding.artifactId ||
        job.artifact.digest !== retained.binding.digest ||
        job.artifact.manifestDigest !== retained.binding.manifestDigest
      )
        fail("The persisted export job changed after restart.");
      artifactResponse = retainedArtifact;
    } else {
      enter("project-setup");
      await expect(
        page.getByRole("heading", { name: "Create a project" }),
      ).toBeVisible();
      await dismiss();
      await page.getByText("Blank canvas", { exact: true }).click();
      await page
        .getByRole("textbox", { name: "Project name", exact: true })
        .fill("Standalone CI queue");
      await button("Create project").click();
      await expect(page).toHaveURL(
        /\/projects\/(?!new(?:\?|$))[^/]+(?:\/editor)?(?:\?.*)?$/u,
      );
      if (!new URL(page.url()).pathname.endsWith("/editor"))
        await page
          .getByRole("link", { name: "Open canvas", exact: true })
          .click();
      const editor = page.locator(".architecture-editor");
      const tryEditing = button("Try editing");
      await expect(editor.or(tryEditing).first()).toBeVisible();
      if (await tryEditing.isVisible()) await tryEditing.click();
      await expect(editor).toBeVisible();
      await dismiss();
      const search = page.getByRole("searchbox", { name: "Search services" });
      if (!(await search.isVisible()))
        await page
          .getByRole("button", {
            name: /(?:open|show) (?:the )?service catalog/i,
          })
          .click();
      await search.fill("SQS queue");
      await page
        .getByRole("button", {
          name: /^(?:Add|Drag or add) SQS queue to canvas$/u,
        })
        .press("Enter");
      await expect(page.locator("[data-architecture-node-id]")).toHaveCount(1);
      const issues = page.getByRole("dialog", { name: "Issues workspace" });
      if (!(await issues.isVisible()))
        await page
          .getByRole("navigation", { name: "Workspace tools" })
          .getByRole("button", { name: "Issues", exact: true })
          .click();
      await issues
        .getByRole("button", { name: "Run validation", exact: true })
        .click();
      await expect(
        issues.getByText("Current and complete", { exact: true }),
      ).toBeVisible({ timeout: 30_000 });
      await page.keyboard.press("Escape");
      await expect(button("Open save and recovery status")).toContainText(
        "Saved",
      );
      await button("Create Solution Revision").click();
      const revision = page.getByRole("link", {
        name: "Open read-only Solution Revision",
        exact: true,
      });
      await expect(revision).toBeVisible();
      await revision.click();
      await expect(page).toHaveURL(/\/projects\/[^/]+\/revisions\/[^/?#]+$/u);
      const match = /\/projects\/([^/]+)\/revisions\/([^/]+)$/u.exec(
        new URL(page.url()).pathname,
      );
      if (!match) fail("A frozen project revision was not opened.");
      [, project, revisionId] = match;
      if (!selector.test(project) || !selector.test(revisionId))
        fail("The frozen project revision has invalid selectors.");
      await page
        .getByText("Technical revision details", { exact: true })
        .click();
      await page
        .getByLabel("Infrastructure target", { exact: true })
        .selectOption("cloudformation");
      await page.getByLabel("Environment type").selectOption("test");
      await page.getByLabel("Export name").fill("standalone-ci-queue");

      enter("export-worker");
      const root = artifactRoot(project);
      [artifactResponse] = await Promise.all([
        response(
          "GET",
          (path) =>
            path.startsWith(root) &&
            /^solutionartifact(?:_[A-Za-z0-9-]+)+$/u.test(
              path.slice(root.length),
            ),
          90_000,
        ),
        button("Generate export").click(),
      ]);
    }
    if (!artifactResponse.ok())
      fail("The worker did not publish artifact metadata.");
    const { data: artifact } = await artifactResponse.json();
    const exportPath = projectRoot + project + "/exports/" + artifact.jobId;
    const binding = {
      projectId: project,
      solutionRevisionId: revisionId,
      jobId: artifact.jobId,
      artifactId: artifact.id,
      archiveFileName: artifact.archiveFileName,
      digest: artifact.digest,
      manifestDigest: artifact.manifestDigest,
      sizeBytes: artifact.sizeBytes,
      fileCount: artifact.fileCount,
    };
    if (
      artifact.projectId !== project ||
      artifact.solutionRevisionId !== revisionId ||
      !selector.test(artifact.jobId) ||
      !selector.test(artifact.id) ||
      !digest.test(artifact.digest) ||
      !digest.test(artifact.manifestDigest) ||
      new URL(artifactResponse.url()).pathname !==
        artifactRoot(project) + artifact.id ||
      new URL(page.url()).pathname !== exportPath ||
      (retained && !isDeepStrictEqual(binding, retained.binding))
    )
      fail(
        "Published artifact does not belong to the frozen project revision.",
      );
    enter("grant-download");
    const grantPath = artifactRoot(project) + artifact.id + "/download-grants";
    const [grantResponse, contentResponse, download] = await Promise.all([
      response("POST", (path) => path === grantPath),
      response(
        "GET",
        (path) => path.startsWith(grantPath + "/") && path.endsWith("/content"),
        25_000,
      ),
      page.waitForEvent("download", { timeout: 25_000 }),
      button("Download ZIP").click(),
    ]);
    if (grantResponse.status() !== 201)
      fail("The service did not issue a real download grant.");
    const { data: grant } = await grantResponse.json();
    if (
      grant.artifactId !== artifact.id ||
      !selector.test(grant.id) ||
      grant.id === retained?.grantId ||
      grant.digest !== artifact.digest ||
      grant.sizeBytes !== artifact.sizeBytes ||
      grant.fileName !== artifact.archiveFileName ||
      !contentResponse.ok() ||
      new URL(contentResponse.url()).pathname !==
        grantPath + "/" + grant.id + "/content" ||
      new URL(contentResponse.url()).pathname !== "/api" + grant.url ||
      contentResponse.headers()["content-type"] !== "application/zip" ||
      download.suggestedFilename() !== artifact.archiveFileName
    )
      fail("The downloaded ZIP is not bound to the worker artifact and grant.");
    await download.saveAs(join(scratch, "download.zip"));
    await writeFile(join(scratch, "artifact.json"), JSON.stringify(artifact), {
      mode: 0o600,
    });
    completed = true;
    return { binding, exportPath, grantId: grant.id };
  } catch {
    fail(
      "The loopback Chromium journey failed. Browser data and owner proof were withheld.",
    );
  } finally {
    signal.removeEventListener("abort", interrupt);
    if (completed) enter("browser-disposal");
    try {
      await close();
      progress[browserCleanup] = "completed";
    } catch {
      if (completed) fail("Loopback Chromium disposal could not be confirmed.");
    }
  }
}

function lifecycleReceipt(output) {
  const receipt = JSON.parse(output);
  if (
    receipt?.state !== "settled" ||
    !["completed", "failed", "timed-out", "cancelled"].includes(
      receipt.outcome,
    ) ||
    typeof receipt.needsStop !== "boolean"
  )
    fail("The CI launcher did not confirm settlement.");
  return receipt;
}

async function withCleanup(work, cleanup) {
  let outcome;
  try {
    outcome = { value: await work() };
  } catch (error) {
    outcome = { error };
  }
  try {
    await cleanup();
  } catch (error) {
    if (
      outcome.error instanceof SelfHostError &&
      error instanceof SelfHostError
    )
      fail(outcome.error.message + " " + error.message);
    if ("error" in outcome) throw outcome.error;
    throw error;
  }
  if ("error" in outcome) throw outcome.error;
  return outcome.value;
}

function identitySnapshot(receipt, project) {
  if (
    receipt?.project !== project ||
    !Array.isArray(receipt.services) ||
    receipt.services.length !== 2 ||
    receipt.services.some((service, index) => {
      const role = index === 0 ? "app" : "postgres";
      const volume = project + (index === 0 ? "_objects" : "_postgres-data");
      return (
        service?.service !== role ||
        Object.keys(service).length !== 5 ||
        typeof service.containerId !== "string" ||
        typeof service.imageId !== "string" ||
        typeof service.startedAt !== "string" ||
        !hash.test(service.containerId) ||
        !digest.test(service.imageId) ||
        !/^[1-9]\d{3}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/u.test(
          service.startedAt,
        ) ||
        !Number.isFinite(Date.parse(service.startedAt)) ||
        service.volume !== volume
      );
    }) ||
    receipt.services[0].containerId === receipt.services[1].containerId
  )
    fail("The smoke received an invalid project identity.");
  return { project, services: receipt.services };
}

function assertResourceReceipts(resources, services) {
  if (
    !Array.isArray(resources) ||
    resources.length !== 2 ||
    resources.some((receipt, index) => {
      const role = index === 0 ? "app" : "postgres";
      const units = index === 0 ? 2 : 1;
      const cpu = /^([1-9]\d{0,11}) ([1-9]\d{0,11})$/u.exec(receipt?.cpuMax);
      return (
        receipt?.service !== role ||
        Object.keys(receipt).length !== 5 ||
        typeof receipt.containerId !== "string" ||
        typeof receipt.cpuMax !== "string" ||
        !hash.test(receipt.containerId) ||
        (services && services[index].containerId !== receipt.containerId) ||
        receipt.memoryBytes !== units * 1_073_741_824 ||
        receipt.nanoCpus !== units * 1_000_000_000 ||
        !cpu ||
        BigInt(cpu[1]) !== BigInt(cpu[2]) * BigInt(units)
      );
    }) ||
    resources[0].containerId === resources[1].containerId
  )
    fail(
      "The smoke requires app and PostgreSQL resource receipts for the expected containers.",
    );
}

export async function runSmoke({
  stage,
  journey,
  restartProject,
  progress = {},
}) {
  progress.phase = "startup";
  const startup = lifecycleReceipt(await stage("start"));
  let stopEligible = startup.needsStop;
  progress.cleanup = stopEligible ? "pending" : "unneeded";
  let stopIdentity;
  const requireSettlement = () => {
    stopEligible = false;
    progress.cleanup = "withheld";
  };
  const allowStop = (snapshot) => {
    stopEligible = true;
    stopIdentity = ciIdentityHash(snapshot);
    progress.cleanup = "pending";
  };
  const observe = async () => {
    const receipt = JSON.parse(
      await stage("restart-identity", undefined, requireSettlement),
    );
    const snapshot = identitySnapshot(receipt, restartProject);
    if (
      receipt.state !== "observed" ||
      receipt.outcome !== "completed" ||
      receipt.identitySha256 !== ciIdentityHash(snapshot)
    )
      fail("The smoke did not confirm the project identity.");
    return snapshot;
  };
  return withCleanup(
    async () => {
      if (startup.outcome !== "completed" || !startup.needsStop)
        fail(
          "Standalone CI startup settled without readiness: " + startup.outcome,
        );
      progress.phase = "initial resources";
      const resources = JSON.parse(await stage("ci:verify-resources"));
      assertResourceReceipts(resources);
      if (!restartProject) {
        progress.phase = "initial export";
        const archive = await journey();
        progress.phase = "final cleanup";
        return { resources, archive };
      }

      progress.phase = "initial identity";
      const before = await observe();
      assertResourceReceipts(resources, before.services);
      allowStop(before);
      progress.phase = "initial export";
      const initial = await journey();

      progress.phase = "restart";
      const restarted = lifecycleReceipt(
        await stage("restart", ciIdentityHash(before), requireSettlement),
      );
      const after = identitySnapshot(restarted.after, restartProject);
      if (
        restarted.outcome !== "completed" ||
        !restarted.needsStop ||
        !isDeepStrictEqual(restarted.before, before)
      )
        fail(
          "The smoke did not confirm a restart of the expected generations.",
        );
      assertCiRestartTransition(before, after);
      assertResourceReceipts(restarted.resources, after.services);
      allowStop(after);

      progress.phase = "redownload";
      const repeated = await journey(initial.retained);
      if (!isDeepStrictEqual(initial.archive, repeated.archive))
        fail("The redownload did not match the original verified archive.");
      const { projectId, solutionRevisionId, jobId, artifactId } =
        initial.retained.binding;
      progress.phase = "final cleanup";
      return {
        resources,
        archive: {
          ...initial.archive,
          projectId,
          solutionRevisionId,
          jobId,
          artifactId,
        },
        restart: {
          before,
          after,
          resources: restarted.resources,
          redownloadMatched: true,
        },
      };
    },
    async () => {
      if (stopEligible) {
        progress.cleanup = "unconfirmed";
        const stop = lifecycleReceipt(await stage("stop", stopIdentity));
        if (
          stop.outcome !== "completed" ||
          stop.needsStop ||
          stop.identitySha256 !== stopIdentity
        )
          fail("Standalone CI drain did not finish within the run budget.");
        progress.cleanup = "completed";
      }
    },
  );
}

async function beforeWorkDeadline(work, signal) {
  let interrupt;
  try {
    const deadline = new Promise((_, reject) => {
      interrupt = () =>
        reject(new SelfHostError("Standalone CI work was interrupted."));
      if (signal.aborted) interrupt();
      else signal.addEventListener("abort", interrupt, { once: true });
    });
    return await Promise.race([work, deadline]);
  } finally {
    signal.removeEventListener("abort", interrupt);
  }
}

async function checkoutReceipt(deadline) {
  const { CI, GITHUB_ACTIONS, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = process.env;
  const github =
    CI === "true" ||
    GITHUB_ACTIONS !== undefined ||
    GITHUB_RUN_ID !== undefined ||
    GITHUB_RUN_ATTEMPT !== undefined;
  if (
    github &&
    (GITHUB_ACTIONS !== "true" ||
      !/^[1-9]\d{0,19}$/u.test(GITHUB_RUN_ID) ||
      !/^[1-9]\d{0,8}$/u.test(GITHUB_RUN_ATTEMPT))
  )
    fail("A GitHub Actions run ID and attempt are required for CI evidence.");
  const git = async (args) => {
    const timeout = Math.min(5000, deadline - Date.now());
    if (timeout <= 0)
      fail("The smoke deadline ended before checkout verification.");
    return (
      await run("git", ["--no-optional-locks", ...args], {
        cwd: root,
        env: { PATH: process.env.PATH },
        timeout,
      })
    ).stdout.trim();
  };
  const output = await git(["rev-parse", "--show-toplevel", "HEAD"]);
  const [top, commit, extra] = output.split("\n");
  if (
    top !== (await realpath(root)) ||
    !/^[a-f0-9]{40}$/u.test(commit) ||
    extra !== undefined ||
    (await git(["status", "--porcelain=v1", "--untracked-files=all"]))
  )
    fail("A clean and exact smoke source checkout is required.");
  return {
    commit,
    ...(github && {
      githubRunId: GITHUB_RUN_ID,
      githubRunAttempt: GITHUB_RUN_ATTEMPT,
    }),
  };
}

async function main(
  path = process.argv[2],
  deadlineArgument = process.argv[3],
  option = process.argv[4],
) {
  const deadline = Number(deadlineArgument);
  const workEnd = deadline - 180_000;
  if (
    !Number.isSafeInteger(deadline) ||
    deadline > Date.now() + 1_800_000 ||
    workEnd <= Date.now()
  )
    fail(
      "An absolute CI job deadline within 30 minutes and a cleanup reserve are required.",
    );
  if (option !== undefined && option !== "--restart")
    fail("The smoke accepts only the optional --restart flag.");
  const source = await checkoutReceipt(workEnd);
  const progress = {
    phase: "fixture",
    journeyStage: "not-started",
    cleanup: "not-started",
    initialTransport: "not-started",
    reopenedTransport: "not-started",
    initialBrowser: "not-started",
    reopenedBrowser: "not-started",
    scratchCleanup: "not-started",
  };
  const cancellation = new AbortController();
  const interrupt = () => cancellation.abort();
  process.on("SIGTERM", interrupt);
  process.on("SIGINT", interrupt);
  try {
    const result = await driveSmoke({
      path,
      deadline,
      workEnd,
      restart: option === "--restart",
      cancellation: cancellation.signal,
      progress,
    });
    progress.phase = "checkout recheck";
    if (!isDeepStrictEqual(await checkoutReceipt(deadline), source))
      fail("The smoke source checkout changed during the run.");
    // Normal expiry of work time still allows final cleanup and reporting.
    progress.phase = "completion";
    if (cancellation.signal.aborted)
      fail("Standalone CI was cancelled by the caller.");
    process.stdout.write(
      JSON.stringify({
        source,
        ...result,
        cleanup: progress.cleanup,
        initialTransport: progress.initialTransport,
        reopenedTransport: progress.reopenedTransport,
        initialBrowser: progress.initialBrowser,
        reopenedBrowser: progress.reopenedBrowser,
        scratchCleanup: progress.scratchCleanup,
      }) + "\n",
    );
  } catch (error) {
    process.stderr.write(
      JSON.stringify({
        state: "failed",
        source,
        phase: progress.phase,
        journeyStage: progress.journeyStage,
        cleanup: progress.cleanup,
        initialTransport: progress.initialTransport,
        reopenedTransport: progress.reopenedTransport,
        initialBrowser: progress.initialBrowser,
        reopenedBrowser: progress.reopenedBrowser,
        scratchCleanup: progress.scratchCleanup,
        cancelled: cancellation.signal.aborted,
      }) + "\n",
    );
    throw error;
  } finally {
    process.off("SIGTERM", interrupt);
    process.off("SIGINT", interrupt);
  }
}

async function driveSmoke({
  path,
  deadline,
  workEnd,
  restart,
  cancellation,
  progress,
}) {
  const { settings, publicOrigin, proof } = await fixture(path);
  const work = AbortSignal.any([
    cancellation,
    AbortSignal.timeout(Math.max(1, workEnd - Date.now())),
  ]);
  const scratch = await mkdtemp(join(tmpdir(), "cloudmarkup-ci-smoke-"));
  progress.scratchCleanup = "unconfirmed";
  let completed = false;
  const env = {
    ...settings,
    PATH: process.env.PATH,
    DOCKER_CONFIG: scratch,
    COMPOSE_DISABLE_ENV_FILE: "1",
  };
  const stage = async (command, expected, onAttempt) => {
    const identity = command === "restart-identity";
    const lifecycle =
      identity ||
      command === "start" ||
      command === "stop" ||
      command === "restart";
    const stop = command === "stop";
    const settlement = identity ? 15_000 : 165_000;
    if (lifecycle && (stop ? deadline : workEnd) - Date.now() < settlement)
      fail("Insufficient CI budget for " + command + " settlement.");
    if (!stop) work.throwIfAborted();
    const args = lifecycle
      ? [
          launcher,
          "ci:" + command,
          identity ? "10000" : stop ? "150000" : "120000",
          String(settlement),
          ...(expected ? [expected] : []),
        ]
      : [launcher, command];
    onAttempt?.();
    const operation = run(process.execPath, args, {
      env,
      ...(lifecycle ? {} : { signal: work, timeout: settlement }),
    });
    const cancelLifecycle = () => operation.child.kill("SIGTERM");
    if (lifecycle && !stop)
      work.addEventListener("abort", cancelLifecycle, { once: true });
    try {
      const { stdout } = await operation;
      return stdout;
    } catch (error) {
      if (command === "start" && error.code === 1 && error.stdout)
        return error.stdout;
      if (lifecycle)
        fail(
          "CI " +
            command +
            " did not confirm settlement; operator evidence and volumes must be preserved.",
        );
      fail("Standalone smoke stage failed: " + command);
    } finally {
      work.removeEventListener("abort", cancelLifecycle);
    }
  };
  try {
    const result = await runSmoke({
      stage,
      restartProject: restart
        ? settings.CLOUDMARKUP_SELF_HOST_PROJECT
        : undefined,
      progress,
      async journey(retained) {
        progress.journeyStage = "listener";
        work.throwIfAborted();
        const downloadDir = join(scratch, retained ? "reopened" : "initial");
        await mkdir(downloadDir, { mode: 0o700 });
        const transportPhase = retained
          ? "reopenedTransport"
          : "initialTransport";
        progress[transportPhase] = "unconfirmed";
        const transport = spawn(process.execPath, [launcher, "transport"], {
          env,
          stdio: ["ignore", "pipe", "ignore"],
        });
        const closed = new Promise((resolve) => {
          transport.once("close", (code, signal) => resolve({ code, signal }));
          transport.once("error", () => resolve({ error: true }));
        });
        const listening = new Promise((resolve) => {
          let text = "";
          transport.stdout.setEncoding("utf8");
          transport.stdout.on("data", (chunk) => {
            text += chunk;
            if (text.length > 4096) resolve(false);
            else if (
              text
                .split("\n")
                .some((line) =>
                  line.startsWith(
                    "Loopback transport listening at " + publicOrigin + ". ",
                  ),
                )
            )
              resolve(true);
          });
        });
        return withCleanup(
          async () => {
            if (
              !(await beforeWorkDeadline(
                Promise.race([
                  listening,
                  closed.then(() => false),
                  delay(15_000, false, { ref: false }),
                ]),
                work,
              ))
            )
              fail("The launcher did not admit its own loopback listener.");
            for (let attempt = 0; attempt < 30; attempt++) {
              if (transport.exitCode !== null || transport.signalCode !== null)
                fail("The standalone loopback transport stopped.");
              const ready = await fetch(publicOrigin + "/ready", {
                redirect: "error",
                signal: AbortSignal.any([work, AbortSignal.timeout(900)]),
              }).then(
                (response) => response.ok,
                () => false,
              );
              if (ready) {
                work.throwIfAborted();
                const downloaded = await beforeWorkDeadline(
                  browserExport(
                    publicOrigin,
                    proof,
                    downloadDir,
                    work,
                    retained,
                    progress,
                  ),
                  work,
                );
                progress.journeyStage = "zip-verification";
                try {
                  const { stdout } = await run(
                    "python3",
                    [
                      join(root, "scripts/self-host/verify-ci-smoke-zip.py"),
                      downloadDir,
                    ],
                    { timeout: 10_000, env, signal: work },
                  );
                  const archive = JSON.parse(stdout);
                  const { binding } = downloaded;
                  if (
                    archive.archiveSha256 !== binding.digest ||
                    archive.manifestSha256 !== binding.manifestDigest ||
                    archive.solutionRevisionId !== binding.solutionRevisionId ||
                    archive.sizeBytes !== binding.sizeBytes ||
                    archive.fileCount !== binding.fileCount
                  )
                    fail(
                      "The ZIP verification receipt does not match the retained artifact.",
                    );
                  if (retained) {
                    const [original, reopened] = await Promise.all(
                      [
                        join(scratch, "initial", "download.zip"),
                        join(downloadDir, "download.zip"),
                      ].map((file) => readFile(file, { signal: work })),
                    );
                    if (!original.equals(reopened))
                      fail("The reopened ZIP bytes changed after restart.");
                  }
                  progress.journeyStage = "transport-disposal";
                  return restart ? { archive, retained: downloaded } : archive;
                } catch {
                  fail(
                    "The browser ZIP did not match the retained artifact and manifest.",
                  );
                }
              }
              await delay(500, undefined, { signal: work });
            }
            fail("The standalone loopback readiness deadline expired.");
          },
          async () => {
            transport.kill("SIGTERM");
            const stopped = await Promise.race([
              closed,
              delay(10_000, undefined, { ref: false }),
            ]);
            if (!stopped) fail("Loopback transport disposal deadline expired.");
            if (stopped.error)
              fail(
                "Loopback transport process error prevented disposal confirmation.",
              );
            if (stopped.signal)
              fail(
                "Loopback transport signal " +
                  stopped.signal +
                  " prevented disposal confirmation.",
              );
            if (stopped.code !== 0 || stopped.signal !== null)
              fail(
                "Loopback transport exit code " +
                  (Number.isInteger(stopped.code) ? stopped.code : "unknown") +
                  " did not confirm disposal.",
              );
            progress[transportPhase] = "completed";
          },
        );
      },
    });
    completed = true;
    return result;
  } finally {
    try {
      await rm(scratch, { recursive: true, force: true });
      progress.scratchCleanup = "completed";
    } catch {
      if (completed) {
        progress.journeyStage = "scratch-disposal";
        fail("Standalone smoke scratch disposal could not be confirmed.");
      }
    }
  }
}

if (isMain(import.meta.url)) void cli(() => main());
