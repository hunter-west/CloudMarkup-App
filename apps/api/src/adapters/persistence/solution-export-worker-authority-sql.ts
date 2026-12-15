/** Exact worker queries shared with the ordinary runtime's fixed lock bindings. */
export const solutionExportWorkerAuthorizationSql = `SELECT m.membership_id,m.role_key,to_json(r.capabilities)::text AS capabilities_json,
      j.correlation_id,j.lifecycle_status AS root_state,a.lifecycle_status AS attempt_state,
      a.lease_expires_at > clock_timestamp() AS lease_current,
      (j.expires_at IS NULL OR j.expires_at > clock_timestamp()) AS job_current,
      j.cancellation_requested_at IS NOT NULL AS cancellation_requested
      FROM solution_export_runs x
      JOIN async_jobs j ON j.organization_id=x.organization_id AND j.project_id=x.project_id AND j.job_id=x.root_job_id
      JOIN async_job_attempts a ON a.organization_id=j.organization_id AND a.job_id=j.job_id
      JOIN projects p ON p.organization_id=x.organization_id AND p.project_id=x.project_id AND p.lifecycle_status='active'
      JOIN principals actor ON actor.principal_id=x.created_by_principal_id AND actor.lifecycle_status='active'
      JOIN memberships m ON m.organization_id=x.organization_id AND m.principal_id=actor.principal_id AND m.lifecycle_status='active'
      JOIN organizations o ON o.organization_id=m.organization_id AND o.lifecycle_status='active'
      JOIN organization_roles r ON r.organization_id=m.organization_id AND r.role_key=m.role_key AND r.policy_version='authorization-v2'
      WHERE x.organization_id=$1 AND x.project_id=$2 AND x.solution_export_run_id=$3
        AND x.created_by_principal_id=$4 AND j.created_by_principal_id=$4 AND j.idempotency_actor_id=$4
        AND j.family='solution-export-orchestration' AND j.input_sha256=$5
        AND j.solution_revision_id=x.solution_revision_id AND j.solution_manifest_sha256=x.solution_manifest_sha256
        AND j.input_object_id=x.orchestration_input_object_id AND j.input_sha256=x.orchestration_input_sha256
        AND a.attempt_id=$6 AND a.attempt_number=$7 AND a.worker_reference=$8
        AND a.attempt_number=(SELECT max(current_attempt.attempt_number) FROM async_job_attempts current_attempt
          WHERE current_attempt.organization_id=j.organization_id AND current_attempt.job_id=j.job_id)
      FOR SHARE OF p,actor,m,o,r`;

export const solutionExportWorkerObjectMetadataSql = `WITH authorized_execution AS MATERIALIZED (${solutionExportWorkerAuthorizationSql})
      SELECT e.*, CASE WHEN s.object_id IS NULL THEN NULL ELSE row_to_json(s)::text END AS object_json
      FROM authorized_execution e LEFT JOIN stored_objects s
        ON s.organization_id=$1 AND s.project_id=$2 AND s.object_id=$9`;
