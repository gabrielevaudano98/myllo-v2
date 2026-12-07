-- Additive SQL for the publication verifier. Keep the 001 reference unchanged.
-- Roles are capability-only. A later provision step can grant the verifier
-- capability to a dedicated login. Fail closed if either role already exists.
BEGIN;

CREATE ROLE myllo_pdf_locker NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE myllo_pdf_verifier NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT myllo_pdf_locker TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;

GRANT USAGE, CREATE ON SCHEMA myllo_v1 TO myllo_pdf_locker;
GRANT SELECT (id, recovery_epoch), UPDATE (created_at) ON myllo_v1.workspace TO myllo_pdf_locker;
GRANT SELECT (workspace_id, entity, id, deleted_at), UPDATE (id)
    ON myllo_v1.domain_record TO myllo_pdf_locker;
GRANT SELECT (workspace_id, quote_id, id, document_id, document_kind, sealed_version, document_sha256,
    document_bytes, origin, renderer_version, calculation_version, snapshot, snapshot_sha256,
    render_request_sha256, media_set_sha256), UPDATE (id)
    ON myllo_v1.quote_revision TO myllo_pdf_locker;
GRANT SELECT (workspace_id, id, kind, sealed_key, sealed_version, sha256, byte_count, state), UPDATE (id)
    ON myllo_v1.artifact TO myllo_pdf_locker;
GRANT SELECT (workspace_id, quote_id, revision_id, sealed_version, renderer_version,
    snapshot_sha256, pdf_sha256, render_request_sha256, media_set_sha256),
    INSERT (workspace_id, quote_id, revision_id, sealed_version, renderer_version,
    snapshot_sha256, pdf_sha256, render_request_sha256, media_set_sha256)
    ON myllo_v1.publication_attestation TO myllo_pdf_locker;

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

-- Named grants from altered default privileges would bypass worker isolation.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) acl
        WHERE p.oid IN (
            'myllo_v1.lock_pdf_revision_for_attestation(uuid,uuid,uuid,uuid,integer)'::regprocedure,
            'myllo_v1.record_pdf_attestation(jsonb)'::regprocedure
        )
        AND acl.grantee <> p.proowner
    ) THEN
        RAISE EXCEPTION 'Unexpected default privilege on a Myllo PDF verifier function';
    END IF;
END
$$;

GRANT USAGE ON SCHEMA myllo_v1 TO myllo_pdf_verifier;
GRANT EXECUTE ON FUNCTION myllo_v1.lock_pdf_revision_for_attestation(uuid, uuid, uuid, uuid, integer),
    myllo_v1.record_pdf_attestation(jsonb) TO myllo_pdf_verifier;

ALTER FUNCTION myllo_v1.lock_pdf_revision_for_attestation(uuid, uuid, uuid, uuid, integer)
    OWNER TO myllo_pdf_locker;
ALTER FUNCTION myllo_v1.record_pdf_attestation(jsonb) OWNER TO myllo_pdf_locker;
REVOKE CREATE ON SCHEMA myllo_v1 FROM myllo_pdf_locker;
REVOKE SET OPTION FOR myllo_pdf_locker FROM CURRENT_USER;

COMMIT;
