-- Resolve a verified provider subject to an active Myllo owner membership.
BEGIN;

CREATE ROLE myllo_owner_lookup_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE myllo_owner_session NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT myllo_owner_lookup_owner TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;

GRANT USAGE, CREATE ON SCHEMA myllo_v1 TO myllo_owner_lookup_owner;
GRANT SELECT (issuer, subject, principal_id) ON myllo_v1.login_identity TO myllo_owner_lookup_owner;
GRANT SELECT (workspace_id, principal_id, role, revoked_at) ON myllo_v1.workspace_member TO myllo_owner_lookup_owner;
GRANT SELECT (id, recovery_epoch) ON myllo_v1.workspace TO myllo_owner_lookup_owner;

CREATE INDEX active_workspace_owner_by_principal
    ON myllo_v1.workspace_member (principal_id, workspace_id)
    WHERE role = 'owner' AND revoked_at IS NULL;

CREATE POLICY myllo_owner_lookup_member_read ON myllo_v1.workspace_member FOR SELECT
    TO myllo_owner_lookup_owner
    USING (principal_id::text = current_setting('app.owner_principal_id', true)
        AND role = 'owner' AND revoked_at IS NULL);

CREATE FUNCTION myllo_v1.owner_workspace_for_identity(p_issuer text, p_subject text, p_expected_workspace uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_principal uuid;
    v_result jsonb;
    v_previous_principal text := current_setting('app.owner_principal_id', true);
    v_previous_workspace text := current_setting('app.workspace_id', true);
BEGIN
    IF (length(p_issuer) BETWEEN 1 AND 512 AND length(p_subject) BETWEEN 1 AND 256) IS DISTINCT FROM true THEN
        RETURN NULL;
    END IF;

    SELECT principal_id INTO v_principal FROM myllo_v1.login_identity
    WHERE issuer = p_issuer AND subject = p_subject;
    IF NOT FOUND THEN RETURN NULL; END IF;
    -- PostgreSQL restricts declaring custom parameters in CREATE FUNCTION
    -- for a non-superuser. Set the context for this lookup and restore it below.
    PERFORM set_config('app.workspace_id', '', true);
    PERFORM set_config('app.owner_principal_id', v_principal::text, true);

    -- Unless the trusted caller already bound a workspace, require exactly one.
    SELECT CASE WHEN count(*) = 1 THEN jsonb_agg(
        jsonb_build_object('workspaceId', owned.id, 'role', 'owner', 'recoveryEpoch', owned.recovery_epoch)
    )->0 END
    INTO v_result
    FROM (
        SELECT w.id, w.recovery_epoch
        FROM myllo_v1.workspace_member m
        JOIN myllo_v1.workspace w ON w.id = m.workspace_id
        WHERE m.principal_id = v_principal AND m.role = 'owner' AND m.revoked_at IS NULL
            AND (p_expected_workspace IS NULL OR w.id = p_expected_workspace)
        LIMIT 2
    ) owned;
    PERFORM set_config('app.owner_principal_id', coalesce(v_previous_principal, ''), true);
    PERFORM set_config('app.workspace_id', coalesce(v_previous_workspace, ''), true);
    RETURN v_result;
END
$$;

REVOKE ALL ON FUNCTION myllo_v1.owner_workspace_for_identity(text, text, uuid) FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc p CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) acl
        WHERE p.oid = 'myllo_v1.owner_workspace_for_identity(text,text,uuid)'::regprocedure
            AND acl.grantee <> p.proowner
    ) THEN
        RAISE EXCEPTION 'Unexpected default privilege on the Myllo owner lookup function';
    END IF;
END
$$;

GRANT USAGE ON SCHEMA myllo_v1 TO myllo_owner_session;
GRANT EXECUTE ON FUNCTION myllo_v1.owner_workspace_for_identity(text, text, uuid) TO myllo_owner_session;
ALTER FUNCTION myllo_v1.owner_workspace_for_identity(text, text, uuid) OWNER TO myllo_owner_lookup_owner;
REVOKE CREATE ON SCHEMA myllo_v1 FROM myllo_owner_lookup_owner;
REVOKE SET OPTION FOR myllo_owner_lookup_owner FROM CURRENT_USER;

COMMIT;
