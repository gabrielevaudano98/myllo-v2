-- Additive SQL for the publication verifier. Keep the 001 reference unchanged.
-- Before granting EXECUTE, transfer ownership to the dedicated NOLOGIN,
-- NOSUPERUSER, NOBYPASSRLS lock role provisioned by the database operator.
-- That role needs SELECT and a column-level UPDATE grant to take row locks.
-- Use workspace.created_at and id on domain_record, quote_revision and artifact.
-- The verifier login has no membership in the lock role and cannot touch the tables directly.
-- The lock role also needs SELECT and INSERT on publication_attestation.
BEGIN;

CREATE FUNCTION myllo_v1.lock_pdf_revision_for_attestation(
    p_workspace_id uuid, p_quote_id uuid, p_revision_id uuid, p_recovery_epoch uuid, p_renderer_version integer
)
RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object(
        'scope', jsonb_build_object(
            'workspaceId', w.id, 'quoteId', r.quote_id, 'revisionId', r.id, 'recoveryEpoch', w.recovery_epoch
        ),
        'origin', r.origin, 'rendererVersion', p_renderer_version,
        'calculationVersion', r.calculation_version, 'snapshot', r.snapshot,
        'snapshotSha256', r.snapshot_sha256, 'renderRequestSha256', r.render_request_sha256,
        'mediaSetSha256', r.media_set_sha256,
        'pdf', jsonb_build_object(
            'identity', jsonb_build_object(
                'workspaceId', a.workspace_id, 'documentId', a.id,
                'key', a.sealed_key, 'version', a.sealed_version
            ),
            'sha256', a.sha256, 'byteCount', a.byte_count
        )
    )
    FROM myllo_v1.workspace w
    JOIN myllo_v1.quote_revision r ON r.workspace_id = w.id
    JOIN myllo_v1.domain_record q ON q.workspace_id = r.workspace_id
        AND q.entity = 'quote' AND q.id = r.quote_id
    JOIN myllo_v1.artifact a ON a.workspace_id = r.workspace_id AND a.id = r.document_id
        AND a.kind = r.document_kind AND a.sealed_version = r.sealed_version
        AND a.sha256 = r.document_sha256 AND a.byte_count = r.document_bytes
    WHERE w.id = p_workspace_id AND w.recovery_epoch = p_recovery_epoch
        AND w.id::text = current_setting('app.workspace_id', true)
        AND r.quote_id = p_quote_id AND r.id = p_revision_id
        AND q.deleted_at IS NULL AND r.origin = 'myllo'
        AND r.renderer_version = p_renderer_version::text AND a.state = 'verified'
    FOR SHARE OF w, q, r, a
$$;

CREATE FUNCTION myllo_v1.record_pdf_attestation(p_expected jsonb)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_workspace uuid := (p_expected #>> '{scope,workspaceId}')::uuid;
    v_quote uuid := (p_expected #>> '{scope,quoteId}')::uuid;
    v_revision uuid := (p_expected #>> '{scope,revisionId}')::uuid;
    v_renderer integer := (p_expected->>'rendererVersion')::integer;
    v_current jsonb;
BEGIN
    v_current := myllo_v1.lock_pdf_revision_for_attestation(
        v_workspace, v_quote, v_revision,
        (p_expected #>> '{scope,recoveryEpoch}')::uuid, v_renderer
    );
    IF v_current IS NULL OR v_current IS DISTINCT FROM p_expected THEN
        RETURN false;
    END IF;

    INSERT INTO myllo_v1.publication_attestation
        (workspace_id, quote_id, revision_id, sealed_version, renderer_version,
         snapshot_sha256, pdf_sha256, render_request_sha256, media_set_sha256)
    VALUES (v_workspace, v_quote, v_revision, v_current #>> '{pdf,identity,version}', v_renderer::text,
        v_current->>'snapshotSha256', v_current #>> '{pdf,sha256}',
        v_current->>'renderRequestSha256', v_current->>'mediaSetSha256')
    ON CONFLICT (workspace_id, quote_id, revision_id) DO NOTHING;

    -- The prior INSERT may have waited for a concurrent verifier.
    RETURN EXISTS (
        SELECT 1 FROM myllo_v1.publication_attestation
        WHERE (workspace_id, quote_id, revision_id) = (v_workspace, v_quote, v_revision)
            AND (sealed_version, renderer_version, snapshot_sha256, pdf_sha256, render_request_sha256, media_set_sha256)
                = (v_current #>> '{pdf,identity,version}', v_renderer::text,
                   v_current->>'snapshotSha256', v_current #>> '{pdf,sha256}',
                   v_current->>'renderRequestSha256', v_current->>'mediaSetSha256')
    );
END
$$;

REVOKE ALL ON FUNCTION myllo_v1.lock_pdf_revision_for_attestation(uuid, uuid, uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION myllo_v1.record_pdf_attestation(jsonb) FROM PUBLIC;

COMMIT;
