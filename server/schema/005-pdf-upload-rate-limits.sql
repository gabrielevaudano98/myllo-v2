-- Shared per-workspace quota for reserve and complete, with bounded state.
BEGIN;

CREATE ROLE myllo_pdf_limit_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT myllo_pdf_limit_owner TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;

CREATE TABLE myllo_v1.pdf_upload_quota (
    workspace_id uuid NOT NULL REFERENCES myllo_v1.workspace ON DELETE CASCADE,
    operation_kind text NOT NULL CHECK (operation_kind IN ('reserve','complete')),
    scheduled_at timestamptz NOT NULL CHECK (isfinite(scheduled_at)),
    PRIMARY KEY (workspace_id, operation_kind)
);
ALTER TABLE myllo_v1.pdf_upload_quota ENABLE ROW LEVEL SECURITY;
ALTER TABLE myllo_v1.pdf_upload_quota FORCE ROW LEVEL SECURITY;
CREATE POLICY pdf_upload_quota_workspace ON myllo_v1.pdf_upload_quota FOR ALL
    TO myllo_pdf_limit_owner
    USING (workspace_id::text = current_setting('app.workspace_id', true))
    WITH CHECK (workspace_id::text = current_setting('app.workspace_id', true));

GRANT USAGE, CREATE ON SCHEMA myllo_v1 TO myllo_pdf_limit_owner;
GRANT SELECT (id, recovery_epoch), UPDATE (created_at) ON myllo_v1.workspace TO myllo_pdf_limit_owner;
GRANT SELECT (workspace_id, operation_kind, scheduled_at),
    INSERT (workspace_id, operation_kind, scheduled_at), UPDATE (scheduled_at)
    ON myllo_v1.pdf_upload_quota TO myllo_pdf_limit_owner;

CREATE FUNCTION myllo_v1.consume_pdf_upload_quota(p_workspace uuid, p_epoch uuid, p_kind text)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_step interval;
    v_allowance interval;
    v_now timestamptz;
    v_scheduled_at timestamptz;
BEGIN
    CASE p_kind
        WHEN 'reserve' THEN
            v_step := interval '5 seconds';
            v_allowance := v_step * 3;
        WHEN 'complete' THEN
            v_step := interval '2 seconds';
            v_allowance := v_step * 7;
        ELSE
            RAISE EXCEPTION 'Invalid PDF upload operation' USING ERRCODE = '22023';
    END CASE;

    PERFORM 1 FROM myllo_v1.workspace
    WHERE id = p_workspace AND recovery_epoch = p_epoch AND id::text = current_setting('app.workspace_id', true)
    FOR SHARE;
    IF NOT FOUND THEN RETURN -1; END IF;

    INSERT INTO myllo_v1.pdf_upload_quota (workspace_id, operation_kind, scheduled_at)
    VALUES (p_workspace, p_kind, clock_timestamp())
    ON CONFLICT DO NOTHING;

    -- Time spent waiting behind another admission counts toward replenishment.
    SELECT scheduled_at INTO STRICT v_scheduled_at
    FROM myllo_v1.pdf_upload_quota
    WHERE workspace_id = p_workspace AND operation_kind = p_kind
    FOR UPDATE;
    v_now := clock_timestamp();

    IF v_scheduled_at > v_now + v_allowance THEN
        RETURN ceil(extract(epoch FROM v_scheduled_at - v_now - v_allowance))::integer;
    END IF;

    UPDATE myllo_v1.pdf_upload_quota
    SET scheduled_at = greatest(v_scheduled_at, v_now) + v_step
    WHERE workspace_id = p_workspace AND operation_kind = p_kind;
    RETURN 0;
END
$$;

REVOKE ALL ON FUNCTION myllo_v1.consume_pdf_upload_quota(uuid, uuid, text) FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc p CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) acl
        WHERE p.oid = 'myllo_v1.consume_pdf_upload_quota(uuid,uuid,text)'::regprocedure
            AND acl.grantee <> p.proowner
    ) THEN
        RAISE EXCEPTION 'Unexpected default privilege on the Myllo PDF quota function';
    END IF;
END
$$;

GRANT EXECUTE ON FUNCTION myllo_v1.consume_pdf_upload_quota(uuid, uuid, text) TO myllo_pdf_sealer;
ALTER FUNCTION myllo_v1.consume_pdf_upload_quota(uuid, uuid, text) OWNER TO myllo_pdf_limit_owner;
REVOKE CREATE ON SCHEMA myllo_v1 FROM myllo_pdf_limit_owner;
REVOKE SET OPTION FOR myllo_pdf_limit_owner FROM CURRENT_USER;

COMMIT;
