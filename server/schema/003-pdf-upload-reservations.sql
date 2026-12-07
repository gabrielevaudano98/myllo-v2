-- Bind new, ordinary PDF uploads to the recovery epoch in which they were reserved.
BEGIN;

CREATE ROLE myllo_pdf_seal_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE myllo_pdf_sealer NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT myllo_pdf_seal_owner TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;

ALTER TABLE myllo_v1.artifact ADD COLUMN reservation_recovery_epoch uuid;
ALTER TABLE myllo_v1.artifact ADD CONSTRAINT pdf_reservation_kind
    CHECK (reservation_recovery_epoch IS NULL OR (kind = 'quote_pdf' AND association_id IS NULL));

CREATE FUNCTION myllo_v1.keep_pdf_reservation_epoch()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NEW.reservation_recovery_epoch IS DISTINCT FROM OLD.reservation_recovery_epoch THEN
        RAISE EXCEPTION 'PDF reservation epoch is immutable' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER keep_pdf_reservation_epoch
    BEFORE UPDATE ON myllo_v1.artifact
    FOR EACH ROW EXECUTE FUNCTION myllo_v1.keep_pdf_reservation_epoch();

GRANT USAGE, CREATE ON SCHEMA myllo_v1 TO myllo_pdf_seal_owner;
GRANT SELECT (id, recovery_epoch), UPDATE (created_at) ON myllo_v1.workspace TO myllo_pdf_seal_owner;
GRANT SELECT (workspace_id, id, kind, media_type, staging_key, sealed_key, sealed_version,
    sha256, byte_count, state, reservation_recovery_epoch, association_id),
    INSERT (workspace_id, id, kind, media_type, staging_key, sha256, byte_count, state, reservation_recovery_epoch),
    UPDATE (sealed_key, sealed_version, sealed_at, state)
    ON myllo_v1.artifact TO myllo_pdf_seal_owner;

CREATE FUNCTION myllo_v1.load_pdf_upload(p_workspace uuid, p_document uuid, p_epoch uuid)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object(
        'scope', jsonb_build_object('workspaceId', w.id, 'documentId', a.id, 'recoveryEpoch', a.reservation_recovery_epoch),
        'stagingKey', a.staging_key, 'byteCount', a.byte_count, 'sha256', a.sha256, 'state', a.state
    ) || CASE WHEN a.state = 'verified' THEN jsonb_build_object(
        'sealed', jsonb_build_object('workspaceId', w.id, 'documentId', a.id, 'key', a.sealed_key, 'version', a.sealed_version)
    ) ELSE '{}'::jsonb END
    FROM myllo_v1.workspace w
    JOIN myllo_v1.artifact a ON a.workspace_id = w.id
    WHERE w.id = p_workspace AND w.id::text = current_setting('app.workspace_id', true)
        AND w.recovery_epoch = p_epoch AND a.reservation_recovery_epoch = p_epoch AND a.id = p_document
        AND a.kind = 'quote_pdf' AND a.media_type = 'application/pdf' AND a.association_id IS NULL
        AND a.state IN ('awaiting_bytes','verified')
$$;

CREATE FUNCTION myllo_v1.reserve_pdf_upload(p_workspace uuid, p_document uuid, p_epoch uuid, p_sha256 text, p_byte_count integer)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_staging_key text := 'staging/pdf/' || p_workspace::text || '/' || p_epoch::text || '/' || p_document::text;
    v_current jsonb;
BEGIN
    IF p_document IS NULL OR (p_sha256 ~ '^[0-9a-f]{64}$') IS DISTINCT FROM true
        OR (p_byte_count BETWEEN 5 AND 20000000) IS DISTINCT FROM true THEN
        RETURN false;
    END IF;

    PERFORM 1 FROM myllo_v1.workspace
    WHERE id = p_workspace AND recovery_epoch = p_epoch AND id::text = current_setting('app.workspace_id', true)
    FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;

    INSERT INTO myllo_v1.artifact (workspace_id, id, kind, media_type, staging_key, sha256, byte_count, state, reservation_recovery_epoch)
    VALUES (p_workspace, p_document, 'quote_pdf', 'application/pdf', v_staging_key, p_sha256, p_byte_count, 'awaiting_bytes', p_epoch)
    ON CONFLICT DO NOTHING;

    v_current := myllo_v1.load_pdf_upload(p_workspace, p_document, p_epoch);
    RETURN v_current IS NOT NULL AND (v_current->>'sha256') = p_sha256
        AND (v_current->>'byteCount')::integer = p_byte_count AND (v_current->>'stagingKey') = v_staging_key;
END
$$;

CREATE FUNCTION myllo_v1.confirm_pdf_upload(p_expected jsonb, p_sealed jsonb)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_workspace uuid := (p_expected #>> '{scope,workspaceId}')::uuid;
    v_document uuid := (p_expected #>> '{scope,documentId}')::uuid;
    v_epoch uuid := (p_expected #>> '{scope,recoveryEpoch}')::uuid;
    v_key text := 'sealed/pdf/' || v_workspace::text || '/' || v_document::text || '/' || (p_expected->>'sha256');
    v_version text := p_sealed->>'version';
    v_current jsonb;
BEGIN
    IF (length(v_version) BETWEEN 1 AND 512) IS DISTINCT FROM true OR v_version = 'null'
        OR p_sealed IS DISTINCT FROM jsonb_build_object('workspaceId',v_workspace,'documentId',v_document,'key',v_key,'version',v_version) THEN
        RETURN false;
    END IF;

    PERFORM 1 FROM myllo_v1.workspace
    WHERE id = v_workspace AND recovery_epoch = v_epoch AND id::text = current_setting('app.workspace_id', true)
    FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;

    PERFORM 1 FROM myllo_v1.artifact
    WHERE workspace_id = v_workspace AND id = v_document FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;

    v_current := myllo_v1.load_pdf_upload(v_workspace, v_document, v_epoch);
    IF v_current IS NULL OR (v_current - 'state' - 'sealed') IS DISTINCT FROM (p_expected - 'state' - 'sealed') THEN
        RETURN false;
    END IF;
    IF v_current->>'state' = 'verified' THEN
        RETURN (v_current->'sealed') = p_sealed
            AND (p_expected->>'state' = 'awaiting_bytes' OR p_expected = v_current);
    END IF;
    IF p_expected IS DISTINCT FROM v_current THEN RETURN false; END IF;

    UPDATE myllo_v1.artifact
    SET state = 'verified', sealed_key = v_key, sealed_version = v_version, sealed_at = clock_timestamp()
    WHERE workspace_id = v_workspace AND id = v_document;
    RETURN FOUND;
END
$$;

REVOKE ALL ON FUNCTION myllo_v1.load_pdf_upload(uuid, uuid, uuid),
    myllo_v1.reserve_pdf_upload(uuid, uuid, uuid, text, integer), myllo_v1.confirm_pdf_upload(jsonb, jsonb) FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc p CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) acl
        WHERE p.oid IN (
            'myllo_v1.load_pdf_upload(uuid,uuid,uuid)'::regprocedure,
            'myllo_v1.reserve_pdf_upload(uuid,uuid,uuid,text,integer)'::regprocedure,
            'myllo_v1.confirm_pdf_upload(jsonb,jsonb)'::regprocedure
        ) AND acl.grantee <> p.proowner
    ) THEN
        RAISE EXCEPTION 'Unexpected default privilege on a Myllo PDF sealing function';
    END IF;
END
$$;

GRANT USAGE ON SCHEMA myllo_v1 TO myllo_pdf_sealer;
GRANT EXECUTE ON FUNCTION myllo_v1.load_pdf_upload(uuid, uuid, uuid),
    myllo_v1.reserve_pdf_upload(uuid, uuid, uuid, text, integer), myllo_v1.confirm_pdf_upload(jsonb, jsonb) TO myllo_pdf_sealer;

ALTER FUNCTION myllo_v1.load_pdf_upload(uuid, uuid, uuid) OWNER TO myllo_pdf_seal_owner;
ALTER FUNCTION myllo_v1.reserve_pdf_upload(uuid, uuid, uuid, text, integer) OWNER TO myllo_pdf_seal_owner;
ALTER FUNCTION myllo_v1.confirm_pdf_upload(jsonb, jsonb) OWNER TO myllo_pdf_seal_owner;
REVOKE CREATE ON SCHEMA myllo_v1 FROM myllo_pdf_seal_owner;
REVOKE SET OPTION FOR myllo_pdf_seal_owner FROM CURRENT_USER;

COMMIT;
