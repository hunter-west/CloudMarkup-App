import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  inspectMigrations,
  inspectStandaloneProfile,
  runtimePurposes,
} from "./bootstrap.mjs";
import {
  cli,
  fail,
  isMain,
  outsideRepository,
  root,
  sha256,
} from "./self-host.mjs";

const run = promisify(execFile);
const launcher = join(root, "scripts/self-host/self-host.mjs");
const images = {
  CLOUDMARKUP_NODE_IMAGE:
    "node:24.18.0-bookworm-slim@sha256:d45d78e7929b46875bbd4e29bea672d5bc48186c6c3588306521c815e78352d6",
  CLOUDMARKUP_GO_IMAGE:
    "golang:1.26.8-bookworm@sha256:26de5cf8eac40c12a1ff8de1a634971b4654fd881225eed7ace643b8c769f2f5",
  CLOUDMARKUP_POSTGRES_IMAGE:
    "postgres:17.11-alpine3.24@sha256:4717f90960a225c2d1c5dac50508c401230f693ff626e06e84e6db0a68ded508",
};
const canonicalManifestSha256 =
  "163b32059ae12aba71805405cbb6f98d767b5fb5380324040a2d9f9b5521bf47";
const profileManifestSha256 =
  "0be8cc2baf7898de9a52c4d65a2967c984f5280e88576025ab173f1a02d8e577";
const aclManifestSha256 =
  "cd2c73e23707eb50d920d65a69363cf05f3523f399f3f73b769a89d4b232dce6";
const migrationProfile = "cloudmarkup-standalone-pg17-v1";
const capabilityProfile = "local-editor-core-v1";

async function checkSource() {
  const canonical = await inspectMigrations();
  const profile = await inspectStandaloneProfile();
  const proposals = join(root, "apps/api/authorization-proposals");
  const manifest = join(proposals, "self-host-core-runtime-acl-v2.json");
  const acl = JSON.parse(await readFile(manifest, "utf8"));
  if (
    canonical.count !== 121 ||
    canonical.lastVersion !== "0139" ||
    canonical.manifestSha256 !== canonicalManifestSha256 ||
    profile.profileId !== migrationProfile ||
    profile.engineMajor !== 17 ||
    profile.manifestSha256 !== profileManifestSha256 ||
    (await sha256(manifest)) !== aclManifestSha256 ||
    acl.installedProfileManifestSha256 !== profileManifestSha256 ||
    acl.capabilityProfile !== capabilityProfile ||
    acl.state !== "REVIEW_ONLY_UNARMED" ||
    acl.automaticBootstrap !== false ||
    acl.runtimeActivation !== false
  )
    fail("The reviewed standalone source receipts changed.");
  for (const input of acl.inputs)
    if ((await sha256(join(proposals, input.file))) !== input.checksumSha256)
      fail("A reviewed standalone ACL input changed.");
}

export async function preparePackagedSmoke(env = process.env, execute = run) {
  const deadline = Number(env.SMOKE_JOB_DEADLINE_MS);
  if (
    process.platform !== "linux" ||
    process.arch !== "x64" ||
    env.GITHUB_ACTIONS !== "true" ||
    env.RUNNER_ENVIRONMENT !== "github-hosted" ||
    env.GITHUB_REPOSITORY !== "hunter-west/CloudMarkup-App" ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_RUN_ATTEMPT !== "1" ||
    !/^[1-9]\d{0,19}$/u.test(env.GITHUB_RUN_ID) ||
    !/^[a-f0-9]{40}$/u.test(env.GITHUB_SHA) ||
    env.SMOKE_EXPECTED_SHA !== env.GITHUB_SHA ||
    env.SMOKE_OPT_IN !== "true" ||
    !Number.isSafeInteger(deadline) ||
    deadline > Date.now() + 1_800_000
  )
    fail("Exact disposable standalone dispatch inputs are required.");

  const workLeft = () => {
    const remaining = deadline - 180_000 - Date.now();
    if (remaining < 165_000)
      fail("Insufficient job time remains for guarded standalone startup.");
    return remaining;
  };
  workLeft();
  const hostEnv = { PATH: env.PATH };
  const git = async (args) =>
    (
      await execute("git", args, { cwd: root, env: hostEnv, timeout: 5_000 })
    ).stdout.trim();
  if (
    (await git(["rev-parse", "HEAD"])) !== env.GITHUB_SHA ||
    (await git(["status", "--porcelain=v1", "--untracked-files=all"])) !== ""
  )
    fail("The checkout must match the exact clean dispatch source.");
  await checkSource();

  const project = "cloudmarkup-ci-" + env.GITHUB_RUN_ID + "-1";
  const outside = await outsideRepository(
    join(env.RUNNER_TEMP ?? "", "standalone"),
  );
  const vault = await mkdtemp(outside + "-");
  const runtimeSecrets = join(vault, "runtime-secrets");
  const databaseSecrets = join(runtimeSecrets, "database");
  // Bind mounts must be readable by the container UID. The host vault is 0700.
  await mkdir(runtimeSecrets, { mode: 0o755 });
  await mkdir(databaseSecrets, { mode: 0o755 });
  await chmod(runtimeSecrets, 0o755);
  await chmod(databaseSecrets, 0o755);
  const runtime = JSON.parse(
    await readFile(
      join(root, "scripts/self-host/runtime.example.json"),
      "utf8",
    ),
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
  const settings = {
    ...images,
    CLOUDMARKUP_SELF_HOST_CI_RESOURCES: "1",
    CLOUDMARKUP_SELF_HOST_PROJECT: project,
    CLOUDMARKUP_SELF_HOST_IMAGE: project + ":local",
    CLOUDMARKUP_SELF_HOST_CONFIGURATION_SOURCE: join(vault, "runtime.json"),
    CLOUDMARKUP_RUNTIME_SECRETS_DIRECTORY: runtimeSecrets,
    CLOUDMARKUP_DATABASE_SECRETS_DIRECTORY: databaseSecrets,
    CLOUDMARKUP_POSTGRES_OWNER_PASSWORD_FILE: join(vault, "postgres-owner.txt"),
    CLOUDMARKUP_MIGRATOR_PASSWORD_FILE: join(vault, "migrator.txt"),
    CLOUDMARKUP_OPERATOR_CONFIGURATION_SOURCE: join(vault, "operator.json"),
    CLOUDMARKUP_PROVISIONING_CONFIGURATION_SOURCE: join(
      vault,
      "provisioning.json",
    ),
    CLOUDMARKUP_OWNER_CONFIGURATION_SOURCE: join(vault, "owner.json"),
  };
  const writeMounted = async (path, data, flag = "wx") => {
    await writeFile(path, data, { mode: 0o644, flag });
    await chmod(path, 0o644);
  };
  const writeJson = (path, data, flag) =>
    writeMounted(path, JSON.stringify(data), flag);
  const connection = {
    host: "postgres",
    port: 5432,
    database: "cloudmarkup",
    tls: "disable",
  };
  const migrator = {
    user: "cloudmarkup_admin",
    passwordFile: "/run/secrets/migrator_password",
  };
  const reviewed = { canonicalManifestSha256, profileManifestSha256 };
  const secretPaths = [
    settings.CLOUDMARKUP_POSTGRES_OWNER_PASSWORD_FILE,
    settings.CLOUDMARKUP_MIGRATOR_PASSWORD_FILE,
    ...runtimePurposes.map((role) => join(databaseSecrets, role + ".password")),
    join(runtimeSecrets, "owner-proof.txt"),
  ];
  const values = secretPaths.map(() => randomBytes(32).toString("base64url"));
  if (new Set(values).size !== secretPaths.length)
    fail("Distinct disposable credential generation was not confirmed.");
  for (const [index, path] of secretPaths.entries())
    await writeMounted(path, values[index]);
  await writeJson(settings.CLOUDMARKUP_SELF_HOST_CONFIGURATION_SOURCE, runtime);
  await writeJson(settings.CLOUDMARKUP_OPERATOR_CONFIGURATION_SOURCE, {
    ...connection,
    ...migrator,
    migrationProfile,
    profileManifestSha256,
    manifestSha256: canonicalManifestSha256,
    acknowledgeCanonicalMigrations: true,
    acknowledgeStandaloneProfile: true,
  });
  await writeJson(settings.CLOUDMARKUP_OWNER_CONFIGURATION_SOURCE, {
    ...connection,
    ...migrator,
    ...reviewed,
    acknowledgeInitializeLocalOwner: true,
    owner: {
      principalId: "principal_local_owner",
      ownerDisplayName: "Local owner",
      organizationId: "org_local_owner",
      organizationDisplayName: "Personal",
      slug: "local-owner",
      membershipId: "membership_local_owner",
    },
  });
  const provisioning = settings.CLOUDMARKUP_PROVISIONING_CONFIGURATION_SOURCE;
  const acknowledge = (stage, flag) =>
    writeJson(
      provisioning,
      {
        ...connection,
        ...reviewed,
        migrationProfile,
        aclManifestSha256,
        capabilityProfile,
        acknowledge: stage,
      },
      flag,
    );
  await acknowledge("admin");
  const dockerEnv = {
    PATH: env.PATH,
    DOCKER_CONFIG: vault,
    COMPOSE_DISABLE_ENV_FILE: "1",
  };
  const docker = async (args) =>
    (
      await execute("docker", args, { env: dockerEnv, timeout: 5_000 })
    ).stdout.trim();
  const volumes = (await docker(["volume", "ls", "--quiet"])).split(/\r?\n/u);
  if (
    volumes.includes(project + "_objects") ||
    volumes.includes(project + "_postgres-data") ||
    (await docker([
      "ps",
      "--all",
      "--quiet",
      "--filter",
      "label=com.docker.compose.project=" + project,
    ]))
  )
    fail("Disposable Compose resources already exist.");
  for (const stage of [
    "build",
    "postgres:start",
    "operator:admin",
    "bootstrap",
    "operator:roles",
    "operator:acl",
    "owner:initialize",
    "operator:check",
  ]) {
    if (["operator:roles", "operator:acl", "operator:check"].includes(stage))
      await acknowledge(stage.slice("operator:".length), "w");
    try {
      await execute(process.execPath, [launcher, stage], {
        cwd: root,
        env: { ...dockerEnv, ...settings },
        timeout: workLeft(),
      });
    } catch {
      fail(
        "Packaged setup failed during " +
          stage +
          ". Preserve lock and volumes.",
      );
    }
    process.stderr.write("Completed standalone setup stage " + stage + "\n");
  }
  const envFile = join(vault, "smoke.env");
  await writeFile(
    envFile,
    Object.entries(settings)
      .map(([key, value]) => key + "=" + JSON.stringify(value))
      .join("\n"),
    { mode: 0o600, flag: "wx" },
  );
  return envFile;
}

if (isMain(import.meta.url))
  void cli(async () =>
    process.stdout.write((await preparePackagedSmoke()) + "\n"),
  );
