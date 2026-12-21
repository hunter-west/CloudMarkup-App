# Packaged standalone CI smoke draft

[Public standalone CI preflight](../../.github/workflows/public-standalone-preflight.yml)
passed on standard GitHub-hosted Ubuntu in
[run 50766816167, attempt 1](https://github.com/hunter-west/CloudMarkup-App/actions/runs/50766816167/job/156659482329).
The workflow ref was `main` at `dda1dcf7725a37ca8800a8042e9f88b58b339462`. Both
the workspace and Docker root had 93,611,772 KiB free. The probe reported
`memory.max=67108864` and `cpu.max=50000 100000`. The read-only tooling checkout
was `399e22db790f04e1bf72bf3ac3c9ed5bbc67f7d1`.

The 30 GiB floor comes from the public native workflow. Repeat the checks on the
actual packaged-smoke runner. Cold build storage and time requirements and
capacity in a separate image store remain unmeasured. The probe's readings cover
that disposable container. The packaged job needs its own exact reviewed
checkout and service-level measurements.

## Image tuple for review

Public Docker Official Image tag metadata maps the recorded indexes to the
following `linux/amd64` manifests. For a first packaged run, review the platform
manifest in each row as one tuple.

| Official tag                 | Index SHA-256                                                      | `linux/amd64` manifest SHA-256                                     |
| ---------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `node:24.18.0-bookworm-slim` | `6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d` | `d45d78e7929b46875bbd4e29bea672d5bc48186c6c3588306521c815e78352d6` |
| `golang:1.26.8-bookworm`     | `dc9ad6c05acc7a88e5b71bde60a5fe3bd4b9f0db209011711b464107438a8107` | `26de5cf8eac40c12a1ff8de1a634971b4654fd881225eed7ace643b8c769f2f5` |
| `postgres:17.11-alpine3.24`  | `e5d2edd28b1f8d40a0a6c0c9cdc545b19b56a0d5d88f94bc11a97d970d4700d0` | `4717f90960a225c2d1c5dac50508c401230f693ff626e06e84e6db0a68ded508` |

The standalone Dockerfile checks Go 1.26.8 and Node 24.18.0 and uses the same
Debian Node image for build and runtime. The Go index in the table is the one
recorded for the earlier standalone build. The
[fixed public Go tools recipe](../../infra/images/go-tools/Dockerfile) pins
`sha256:9fdc884aacc3bec89b20ffc69f4bb369c78210e3e4f600387b5128b12c199f81`. That
reference differs from both the tag index and its selected `linux/amd64`
manifest. A shared version string cannot establish image equivalence or carry
the fixed-tool review over to standalone. The older reference's platform child
was unavailable through the public metadata checked here.

PG17 image admission still requires explicit review. The runtime must pass the
PG17 version and role checks and use the existing `/var/lib/postgresql/data`
named mount. Image metadata establishes the proposed platform and tag family.
Runtime verification, publisher attestation, and the packaged operating result
remain unverified here. The preflight probe uses its separate public CI pin.

## Service resource limits

Set `CLOUDMARKUP_SELF_HOST_CI_RESOURCES=1` in the isolated smoke environment
file and select a new, separate `CLOUDMARKUP_SELF_HOST_PROJECT`. The launcher
adds its fixed [resource-only Compose layer](compose.ci-resources.yml) after the
base file for all operator stages. It caps the app at 2 GiB and 2 CPUs and
PostgreSQL at 1 GiB and 1 CPU. Keep the same environment throughout install,
startup, and drain. The regular core and configured-model invocations still use
their established Compose files when the option is unset. The option refuses the
default project, other values, and configured models.

After the documented `start` succeeds, run this read-only gate using the same
environment. A CI driver must stop on failure before starting the loopback
transport or browser:

```sh
set -eu
node --env-file="$SMOKE_ENV" scripts/self-host/self-host.mjs ci:verify-resources \
  > "$RUNNER_TEMP/standalone-service-resources.json"
```

The gate resolves one running container for each Compose service, checks
container identity, project and service labels, configured memory and CPU
limits, then reads `memory.max` and `cpu.max` inside each container. It emits
one bounded JSON receipt after both services pass. Docker failures, missing or
unlimited cgroup values, and quota mismatches exit nonzero. If the smoke
restarts the installation, run the gate again before reopening the browser. The
limits and receipt cover the two services. Build containers and one-shot
operator containers have separate resource requirements.

## Scope to complete before dispatching a packaged smoke

1. Review immutable Node, Go, and PG17 base image references for the exact
   source. Generate only job-local PostgreSQL passwords and a local-owner proof.
   Keep the fixture files outside the checkout and build context, with no
   provider or AWS configuration. Use fresh named volumes, a dedicated Compose
   project, and a `127.0.0.1` transport port. Use
   [the documented launcher](README.md) and its explicit operator stages,
   inspected hashes, and approvals. Configure only
   [deterministic infrastructure export](CONFIGURED_MODELS.md#export-configuration-without-a-provider-key).
2. Prepare the fresh operator fixture from those reviewed inputs. Its project
   name must be unique to the run and attempt and start with `cloudmarkup-ci-`.
   Its local image tag must be `<project>:local`. Use the documented `build` and
   first-install commands through `operator:check`, then leave the app stopped.
   Use the exact `runtime.example.json` with a dedicated loopback port and only
   the documented deterministic export adapter and image-generated settings
   added. The driver rejects other configuration and never supplies stage
   acknowledgements.
3. On the conforming runner, with lock-pinned Playwright and Chromium already
   installed and Chromium's sandbox supported, run:

   ```sh
   node scripts/self-host/ci-smoke.mjs "$SMOKE_ENV" "$SMOKE_JOB_DEADLINE_MS"
   ```

   The driver uses the same launcher for `start`, the two-service resource gate,
   and loopback transport. Real Chromium signs in with the fixture proof, saves
   and freezes a single SQS queue, and requests a CloudFormation ZIP from the
   real worker. It compares the browser ZIP with both the grant and retained
   artifact, then checks the manifest, every entry, and the SQS template in an
   isolated directory. The launcher performs guarded stop. The driver prints the
   compact receipt after stop succeeds. No browser trace, credentials, or
   archive body belongs in a published artifact.

   Select the restart journey explicitly by appending `--restart`:

   ```sh
   node scripts/self-host/ci-smoke.mjs "$SMOKE_ENV" "$SMOKE_JOB_DEADLINE_MS" --restart
   ```

   This mode confirms disposal of the first loopback transport, uses the guarded
   restart with both service resource observations, and opens a fresh browser
   session and transport. It signs in again to the same export job, checks the
   persisted job and artifact IDs and digests, requests a new grant, and
   verifies the new download against the original ZIP and manifest. The final
   guarded stop binds the observed post-restart generations. An inconclusive
   restart withholds automatic stop and leaves reconciliation to the operator.

   Start with a clean Git checkout. Successful output records the actual commit,
   service and ZIP observations, and final cleanup outcome. GitHub Actions
   execution also requires the run ID and attempt. When there is a source-bound
   failure after preflight, the driver reports its phase and transport and
   application cleanup states separately from the error message.

Set `SMOKE_JOB_DEADLINE_MS` to an absolute Unix millisecond deadline no later
than 30 minutes from the beginning of the job. The driver keeps the final three
minutes for transport close and guarded stop. The CI-only launcher commands take
work and settlement budgets. They stop scheduling mutations on a soft deadline
or cancellation, let an admitted command finish within the settlement budget,
and inspect the service before returning a settled receipt. The smoke calls
guarded stop only after a settled receipt reports a running app and the launcher
has released the lock.

An interrupted Docker mutation whose outcome cannot be established, or a stop
without a clean drain, leaves a redacted terminal record in the operator lock.
Retain the project volumes and reconcile the lock using the documented operator
procedure. A runner hard kill may leave just the lock's original owner record.

## Guarded restart

For the isolated running CI project only, add the following command using the
same environment as `ci:start`:

```sh
node --env-file="$SMOKE_ENV" scripts/self-host/self-host.mjs ci:restart-identity 10000 15000
```

The launcher observes both services twice under one existing operator lock. The
receipt binds the Compose project and roles, full container and image IDs, exact
start timestamps, and the expected writable named mounts. An incomplete or
changed observation preserves the lock and exits without issuing a container
mutation.

Pass the receipt's `identitySha256` as `EXPECTED_IDENTITY` when explicitly
requesting a guarded restart of that same isolated project:

```sh
node --env-file="$SMOKE_ENV" scripts/self-host/self-host.mjs ci:restart 150000 165000 "$EXPECTED_IDENTITY"
```

Close the owner transport before invoking the restart. Use a work and settlement
budget that leaves time for guarded cleanup inside the job deadline. The
launcher acquires the project lock, checks the expected identity, drains and
observes the same stopped app and healthy PostgreSQL, and performs the normal
startup. It requires a newer app start and checks the observed PostgreSQL
transition. The final receipt includes both service identities and actual cgroup
readings from the matched post-start containers. An unconfirmed step retains the
lock and volumes for operator reconciliation. The lock coordinates this
checkout's launcher. Run with a single operator and no direct Docker writers.

The normal stop drains the app in place and leaves PostgreSQL running. A
subsequent start uses Compose `up`, which can reuse or recreate either
container. The restart receipt binds each transition to the observed service,
image and named mount. A volume name alone is insufficient evidence of volume
continuity. The opt-in browser driver verifies continuity of the retained export
through a fresh sign-in and byte-for-byte redownload. The manual workflow still
runs preflight only.

The public preflight workflow runs independently. The reviewed image pins,
fixture, browser journey, and cold build still need a conforming-runner
execution. Keep the job within the existing 30-minute workflow policy. Custom
application-source worker admission remains separate.

## Manual packaged proof

The separate
[packaged smoke workflow](../../.github/workflows/public-standalone-packaged-smoke.yml)
requires explicit opt-in, the reviewed `main` SHA, and attempt 1. It repeats
runner preflight before setup. The deadline starts at the first guard step with
one minute allowed for runner overhead within the 30-minute job cap. The driver
reserves the final three minutes for guarded cleanup.

The setup writes job-local fixture files under a private directory outside the
checkout and applies each approved stage in order. On setup failure it stops
without another operator command. Successful smoke output is limited to the
source, artifact, restart and cleanup receipts. PostgreSQL and its volumes stay
on the disposable runner until runner disposal. Unconfirmed settlement leaves
the lock and volumes alone for the remainder of that job.
