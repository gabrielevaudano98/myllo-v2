-- Durable binding for ordinary PDF upload operations.
BEGIN;

CREATE ROLE myllo_pdf_claim_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT myllo_pdf_claim_owner TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;

GRANT USAGE, CREATE ON SCHEMA myllo_v1 TO myllo_pdf_claim_owner;
GRANT SELECT (id, recovery_epoch), UPDATE (created_at) ON myllo_v1.workspace TO myllo_pdf_claim_owner;
GRANT SELECT (workspace_id, operation_id, recovery_epoch, operation_family, request_hash),
    INSERT (workspace_id, operation_id, recovery_epoch, operation_family, request_hash, receipt)
    ON myllo_v1.command_receipt TO myllo_pdf_claim_owner;

CREATE POLICY pdf_upload_claim_scope ON myllo_v1.command_receipt AS RESTRICTIVE FOR ALL
    TO myllo_pdf_claim_owner
    USING (operation_family IN ('pdf_upload_reserve','pdf_upload_complete'))
    WITH CHECK (operation_family IN ('pdf_upload_reserve','pdf_upload_complete'));

CREATE FUNCTION myllo_v1.claim_pdf_upload_operation(
    p_workspace uuid, p_epoch uuid, p_operation uuid, p_family text, p_request_hash text
)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_operation IS NULL OR (p_family IN ('pdf_upload_reserve','pdf_upload_complete')) IS DISTINCT FROM true
        OR (p_request_hash ~ '^[0-9a-f]{64}$') IS DISTINCT FROM true THEN
        RETURN 'conflict';
    END IF;

    PERFORM 1 FROM myllo_v1.workspace
    WHERE id = p_workspace AND recovery_epoch = p_epoch AND id::text = current_setting('app.workspace_id', true)
    FOR SHARE;
    IF NOT FOUND THEN RETURN 'stale'; END IF;

    INSERT INTO myllo_v1.command_receipt (workspace_id, operation_id, recovery_epoch, operation_family, request_hash, receipt)
    VALUES (p_workspace, p_operation, p_epoch, p_family, p_request_hash, '{"status":"claimed"}'::jsonb)
    ON CONFLICT DO NOTHING;

    -- The INSERT may have waited for a concurrent request. Match the winner in a fresh statement.
    IF EXISTS (
        SELECT 1 FROM myllo_v1.command_receipt
        WHERE workspace_id = p_workspace AND operation_id = p_operation AND recovery_epoch = p_epoch
            AND operation_family = p_family AND request_hash = p_request_hash
    ) THEN
        RETURN 'accepted';
    END IF;
    RETURN 'conflict';
END
$$;

REVOKE ALL ON FUNCTION myllo_v1.claim_pdf_upload_operation(uuid, uuid, uuid, text, text) FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc p CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) acl
        WHERE p.oid = 'myllo_v1.claim_pdf_upload_operation(uuid,uuid,uuid,text,text)'::regprocedure
            AND acl.grantee <> p.proowner
    ) THEN
        RAISE EXCEPTION 'Unexpected default privilege on the Myllo PDF claim function';
    END IF;
END
$$;

GRANT EXECUTE ON FUNCTION myllo_v1.claim_pdf_upload_operation(uuid, uuid, uuid, text, text) TO myllo_pdf_sealer;
ALTER FUNCTION myllo_v1.claim_pdf_upload_operation(uuid, uuid, uuid, text, text) OWNER TO myllo_pdf_claim_owner;
REVOKE CREATE ON SCHEMA myllo_v1 FROM myllo_pdf_claim_owner;
REVOKE SET OPTION FOR myllo_pdf_claim_owner FROM CURRENT_USER;

COMMIT;
