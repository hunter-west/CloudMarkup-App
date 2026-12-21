# Packaged standalone CI smoke draft

[Public standalone CI preflight](../../.github/workflows/public-standalone-preflight.yml)
is a local review draft for source `399e22db790f04e1bf72bf3ac3c9ed5bbc67f7d1`.
It uses one manual job on a standard GitHub-hosted Ubuntu runner, a read-only
checkout, the existing tooling tests, and the existing source inspection. The 30
GiB floor comes from the public native workflow and is a conservative preflight
threshold. The disk check covers the workspace and Docker root. The packaged
build's cold storage and time requirements remain unmeasured, as does capacity
in any separate image store. The pinned probe image runs a shell with no
network, ports, or application credentials. Reading its kernel cgroup files
verifies limits for that probe only. Preflight success leaves the packaged
browser smoke open. This draft has no build, installation, browser, or artifact
upload step.

## Scope to complete before dispatching a packaged smoke

1. Review immutable Node, Go, and PG17 base image references for the exact
   source. Generate only job-local PostgreSQL passwords and a local-owner proof.
   Keep the fixture files outside the checkout and build context, with no
   provider or AWS configuration. Use fresh named volumes, a dedicated Compose
   project, and a `127.0.0.1` transport port. Use
   [the documented launcher](README.md) and its explicit operator stages,
   inspected hashes, and approvals. Configure only
   [deterministic infrastructure export](CONFIGURED_MODELS.md#export-configuration-without-a-provider-key).
2. Review a resource-only Compose layer and a narrow way for the launcher to
   select it in CI. At this revision `composeArgs` explicitly supplies its
   Compose files, the core file declares neither `mem_limit` nor `cpus`, and
   `doctor` checks Linux and Compose availability. A `COMPOSE_FILE` setting does
   not add limits to those explicit arguments. The layer needs to apply before
   container creation and preserve the normal build, bootstrap, start,
   transport, and drain paths. Check the app and PostgreSQL container
   identities, configured quotas, and finite `memory.max` and `cpu.max` inside
   each running container. If operator containers are covered by the limit
   claim, check them while their stages run. A missing or mismatched limit fails
   the smoke.
3. Add one browser case against the real loopback transport. Check `/ready`,
   sign in as the synthetic owner, freeze one infrastructure-only revision, and
   download the worker's ZIP. The existing Vite browser fixtures can supply
   interaction patterns and digest assertions. The packaged smoke needs its own
   transport and must receive the real bytes. Record the exact source and image
   identities, stage results, configured and effective limits, download size and
   SHA-256 against the persisted artifact, and each manifest entry checksum.
   Verify guarded stop and retain only a sanitized receipt. Leave fixture
   traces, authentication data, full logs, and the ZIP out of published
   artifacts.

Owner review of the final fixture, workflow visibility, and runtime budget is
pending. This draft leaves custom application-source worker admission separate.
