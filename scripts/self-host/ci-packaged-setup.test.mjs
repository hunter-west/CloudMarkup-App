import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseEnv } from "node:util";
import { preparePackagedSmoke } from "./ci-packaged-setup.mjs";

async function fixture(t, { occupied = false, failAt } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "cloudmarkup-setup-mock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sha = "a".repeat(40);
  const env = {
    PATH: process.env.PATH,
    RUNNER_TEMP: dir,
    RUNNER_ENVIRONMENT: "github-hosted",
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: "hunter-west/CloudMarkup-App",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main",
    GITHUB_RUN_ID: "12345",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_SHA: sha,
    SMOKE_EXPECTED_SHA: sha,
    SMOKE_OPT_IN: "true",
    SMOKE_JOB_DEADLINE_MS: String(Date.now() + 600_000),
    AWS_ACCESS_KEY_ID: "unforwarded-fixture-value",
  };
  const stages = [];
  async function execute(file, args, options) {
    assert.equal(options.env.AWS_ACCESS_KEY_ID, undefined);
    if (file === "git") {
      return { stdout: args[0] === "rev-parse" ? sha : "" };
    }
    if (file === "docker") {
      assert.ok(["volume", "ps"].includes(args[0]));
      return { stdout: occupied ? "cloudmarkup-ci-12345-1_objects\n" : "" };
    }
    assert.equal(file, process.execPath);
    assert.match(args[0], /\/scripts\/self-host\/self-host.mjs$/u);
    assert.equal(
      options.env.CLOUDMARKUP_SELF_HOST_PROJECT,
      "cloudmarkup-ci-12345-1",
    );
    assert.equal(options.env.CLOUDMARKUP_SELF_HOST_CI_RESOURCES, "1");
    const stage = args[1];
    stages.push(stage);
    if (/^operator:(admin|roles|acl|check)$/u.test(stage)) {
      const config = JSON.parse(
        await readFile(
          options.env.CLOUDMARKUP_PROVISIONING_CONFIGURATION_SOURCE,
          "utf8",
        ),
      );
      assert.equal(config.acknowledge, stage.slice(9));
      assert.equal(config.capabilityProfile, "local-editor-core-v1");
    }
    if (stage === failAt)
      throw new Error("mock inconclusive operator completion");
    return { stdout: "" };
  }
  return { dir, env, execute, stages };
}

const linuxAmd64 = process.platform === "linux" && process.arch === "x64";
test(
  "packaged setup scopes exact images, distinct credentials and explicit acknowledgements to the disposable project",
  {
    skip: !linuxAmd64,
  },
  async (t) => {
    const f = await fixture(t);
    const file = await preparePackagedSmoke(f.env, f.execute);
    assert.deepEqual(f.stages, [
      "build",
      "postgres:start",
      "operator:admin",
      "bootstrap",
      "operator:roles",
      "operator:acl",
      "owner:initialize",
      "operator:check",
    ]);
    const settings = parseEnv(await readFile(file, "utf8"));
    for (const [role, expected] of Object.entries({
      NODE: "d45d78e7929b46875bbd4e29bea672d5bc48186c6c3588306521c815e78352d6",
      GO: "26de5cf8eac40c12a1ff8de1a634971b4654fd881225eed7ace643b8c769f2f5",
      POSTGRES:
        "4717f90960a225c2d1c5dac50508c401230f693ff626e06e84e6db0a68ded508",
    }))
      assert.ok(
        settings["CLOUDMARKUP_" + role + "_IMAGE"].endsWith(
          "@sha256:" + expected,
        ),
      );
    const runtime = JSON.parse(
      await readFile(
        settings.CLOUDMARKUP_SELF_HOST_CONFIGURATION_SOURCE,
        "utf8",
      ),
    );
    assert.equal(runtime.server.publicOrigin, "http://127.0.0.1:4317");
    assert.equal(runtime.models, null);
    assert.deepEqual(runtime.adapters.solutionExports.credentialReferences, []);
    assert.ok(
      Object.entries(runtime.adapters).every(
        ([name, config]) => name === "solutionExports" || config === null,
      ),
    );
    const paths = [
      settings.CLOUDMARKUP_POSTGRES_OWNER_PASSWORD_FILE,
      settings.CLOUDMARKUP_MIGRATOR_PASSWORD_FILE,
      ...["api", "proposal", "export", "cleanup", "billing"].map((p) =>
        join(settings.CLOUDMARKUP_DATABASE_SECRETS_DIRECTORY, p + ".password"),
      ),
      join(settings.CLOUDMARKUP_RUNTIME_SECRETS_DIRECTORY, "owner-proof.txt"),
    ];
    const values = await Promise.all(paths.map((p) => readFile(p, "utf8")));
    assert.equal(new Set(values).size, 8);
    assert.ok(values.every((value) => /^[A-Za-z0-9_-]{43}$/u.test(value)));
    assert.ok(paths.every((path) => path.startsWith(f.dir + "/standalone-")));
    assert.equal(
      (await stat(join(settings.CLOUDMARKUP_RUNTIME_SECRETS_DIRECTORY, "..")))
        .mode & 0o777,
      0o700,
    );
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const bootstrap = JSON.parse(
      await readFile(
        settings.CLOUDMARKUP_OPERATOR_CONFIGURATION_SOURCE,
        "utf8",
      ),
    );
    assert.equal(bootstrap.acknowledgeCanonicalMigrations, true);
    assert.equal(bootstrap.acknowledgeStandaloneProfile, true);
    const owner = JSON.parse(
      await readFile(settings.CLOUDMARKUP_OWNER_CONFIGURATION_SOURCE, "utf8"),
    );
    assert.equal(owner.acknowledgeInitializeLocalOwner, true);
  },
);

test(
  "packaged setup refuses unapproved context before any command or fixture write",
  {
    skip: !linuxAmd64,
  },
  async (t) => {
    const f = await fixture(t);
    for (const patch of [
      { GITHUB_REF: "refs/heads/Main" },
      { GITHUB_RUN_ATTEMPT: "2" },
      { SMOKE_EXPECTED_SHA: "b".repeat(40) },
      { SMOKE_OPT_IN: "false" },
      { SMOKE_JOB_DEADLINE_MS: String(Date.now()) },
    ]) {
      await assert.rejects(
        preparePackagedSmoke({ ...f.env, ...patch }, () =>
          assert.fail("Unexpected command"),
        ),
        /disposable standalone dispatch inputs|Insufficient job time/u,
      );
      assert.deepEqual(await readdir(f.dir), []);
    }
  },
);

test(
  "packaged setup refuses existing volumes and stops on unresolved ACL settlement",
  {
    skip: !linuxAmd64,
  },
  async (t) => {
    const occupied = await fixture(t, { occupied: true });
    await assert.rejects(
      preparePackagedSmoke(occupied.env, occupied.execute),
      /resources already exist/u,
    );
    assert.deepEqual(occupied.stages, []);
    const ambiguous = await fixture(t, { failAt: "operator:acl" });
    await assert.rejects(
      preparePackagedSmoke(ambiguous.env, ambiguous.execute),
      /failed during operator:acl.*Preserve lock and volumes/u,
    );
    assert.deepEqual(ambiguous.stages, [
      "build",
      "postgres:start",
      "operator:admin",
      "bootstrap",
      "operator:roles",
      "operator:acl",
    ]);
    const [vault] = await readdir(ambiguous.dir);
    assert.ok(
      (await readdir(join(ambiguous.dir, vault))).includes("provisioning.json"),
    );
  },
);
