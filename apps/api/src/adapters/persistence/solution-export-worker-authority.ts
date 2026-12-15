import {
  parseAsyncJobRecordV1,
  type AsyncJobRecordV1,
} from "@cloudmarkup/schemas";
import { permissionsForRole } from "../../application/authorization.js";
import { ApplicationError } from "../../application/errors.js";
import type { AuthorizedOrganizationScope } from "../../application/persistence.js";
import {
  exportRunText,
  exportRunUnavailable,
} from "./solution-export-run-codec.js";
import { solutionExportExecutionIdentitySchema } from "./solution-export-terminal-codec.js";
import { solutionExportCanonicalExecutionRole } from "./solution-export-canonical-execution-role.js";
import {
  solutionExportWorkerAuthorizationSql,
  solutionExportWorkerObjectMetadataSql,
} from "./solution-export-worker-authority-sql.js";
import {
  sql,
  type SqlDatabase,
  type SqlExecutor,
  type SqlRow,
  type SqlStatement,
} from "./sql.js";

export interface SolutionExportExecutionIdentity {
  readonly jobId: string;
  readonly organizationId: string;
  readonly projectId: string;
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly workerId: string;
  readonly actorId: string;
  readonly inputDigest: string;
}

export function solutionExportExecutionIdentity(
  input: AsyncJobRecordV1,
): SolutionExportExecutionIdentity {
  const root = parseAsyncJobRecordV1(input);
  const attempt = root.attempts.at(-1);
  if (
    root.family !== "solution-export-orchestration" ||
    root.input.family !== "solution-export-orchestration" ||
    root.state !== "running" ||
    root.ownership.projectId === undefined ||
    attempt?.state !== "running" ||
    attempt.lease === undefined
  )
    exportRunUnavailable();
  return Object.freeze({
    jobId: root.jobId,
    organizationId: root.ownership.organizationId,
    projectId: root.ownership.projectId,
    attemptId: attempt.attemptId,
    attemptNumber: attempt.attemptNumber,
    workerId: attempt.lease.workerId,
    actorId: root.idempotency.actorId,
    inputDigest: root.inputDigest,
  });
}

/** Privileged worker authority is derived from an admitted root, never a JWT or payload tenant. */
export class SolutionExportWorkerAuthority implements SqlDatabase {
  readonly permission = "exports.run" as const;
  readonly ownership: {
    readonly organizationId: string;
    readonly projectId: string;
  };
  readonly identity: SolutionExportExecutionIdentity;
  readonly database: SqlDatabase;
  readonly mode:
    | "execution"
    | "terminal"
    | "lifecycle"
    | "orphan-retry"
    | "orphan-reconcile";
  constructor(
    database: SqlDatabase,
    identity: SolutionExportExecutionIdentity,
    mode:
      | "execution"
      | "terminal"
      | "lifecycle"
      | "orphan-retry"
      | "orphan-reconcile" = "execution",
  ) {
    this.database = database;
    this.mode = mode;
    this.identity = Object.freeze(
      solutionExportExecutionIdentitySchema.parse(identity),
    );
    this.ownership = Object.freeze({
      organizationId: identity.organizationId,
      projectId: identity.projectId,
    });
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
  async authorize(tx: SqlExecutor): Promise<AuthorizedOrganizationScope> {
    return (await this.lookup(tx)).scope;
  }
  /** Read exact-owner metadata with the same current worker/tenant/lease query.
   * No authorization or object result is retained across boundaries. */
  objectMetadata(
    objectId: string,
  ): Promise<{ scope: AuthorizedOrganizationScope; row: SqlRow | null }> {
    return this.lookup(this.database, objectId);
  }
  private async lookup(
    tx: SqlExecutor,
    objectId?: string,
  ): Promise<{ scope: AuthorizedOrganizationScope; row: SqlRow | null }> {
    const id = this.identity;
    const result = await tx.query(
      sql(
        objectId === undefined
          ? solutionExportWorkerAuthorizationSql
          : solutionExportWorkerObjectMetadataSql,
        [
          id.organizationId,
          id.projectId,
          id.jobId,
          id.actorId,
          id.inputDigest.slice(7),
          id.attemptId,
          id.attemptNumber,
          id.workerId,
          ...(objectId === undefined ? [] : [objectId]),
        ],
      ),
    );
    const row = result.rows[0];
    const role = solutionExportCanonicalExecutionRole(result.rows);
    const terminal =
      ["succeeded", "failed", "canceled"].includes(
        exportRunText(row?.["root_state"]),
      ) && row?.["root_state"] === row?.["attempt_state"];
    const orphanTerminal =
      (row?.["root_state"] === "failed" &&
        row["attempt_state"] === "orphaned") ||
      (row?.["root_state"] === "expired" &&
        row["attempt_state"] === "canceled");
    const running =
      row?.["root_state"] === "running" &&
      row["attempt_state"] === "running" &&
      row["lease_current"] === true &&
      row["job_current"] === true;
    const valid =
      this.mode === "execution"
        ? running && row["cancellation_requested"] === false
        : this.mode === "terminal"
          ? terminal || orphanTerminal
          : this.mode === "orphan-reconcile"
            ? (row?.["root_state"] === "running" &&
                row["attempt_state"] === "running" &&
                row["lease_current"] === false) ||
              (row?.["root_state"] === "queued" &&
                row["attempt_state"] === "orphaned" &&
                row["job_current"] === true &&
                row["cancellation_requested"] === false) ||
              orphanTerminal ||
              (terminal && row?.["root_state"] === "canceled")
            : this.mode === "orphan-retry"
              ? row?.["job_current"] === true &&
                row["cancellation_requested"] === false &&
                ((row["root_state"] === "running" &&
                  row["attempt_state"] === "running" &&
                  row["lease_current"] === false) ||
                  (row["root_state"] === "queued" &&
                    row["attempt_state"] === "orphaned"))
              : running ||
                terminal ||
                (row?.["root_state"] === "queued" &&
                  ["failed", "orphaned"].includes(
                    String(row["attempt_state"]),
                  ) &&
                  row["job_current"] === true &&
                  row["cancellation_requested"] === false);
    if (!valid)
      throw new ApplicationError(
        "conflict",
        "The export execution is no longer current.",
      );
    let object: unknown = null;
    if (objectId !== undefined && row?.["object_json"] != null) {
      try {
        object = JSON.parse(exportRunText(row["object_json"])) as unknown;
      } catch {
        return exportRunUnavailable();
      }
      if (
        object === null ||
        typeof object !== "object" ||
        Array.isArray(object)
      )
        return exportRunUnavailable();
    }
    return {
      scope: {
        organizationId: id.organizationId,
        principalId: id.actorId,
        sessionId: `worker.${id.attemptId}`,
        correlationId: exportRunText(row?.["correlation_id"]),
        membershipId: exportRunText(row?.["membership_id"]),
        roleKey: role,
        capabilities: permissionsForRole(role),
      },
      row: object as SqlRow | null,
    };
  }
  transaction<T>(work: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    return this.database.transaction(async (tx) => {
      await this.authorize(tx);
      const result = await work(tx);
      await this.authorize(tx);
      return result;
    });
  }
  query<T extends SqlRow = SqlRow>(statement: SqlStatement) {
    return this.transaction((tx) => tx.query<T>(statement));
  }
  scope(): Promise<AuthorizedOrganizationScope> {
    return this.database.transaction((tx) => this.authorize(tx));
  }
}
