-- Myllo v1 · Schema PostgreSQL di riferimento per prove su basi temporanee.
-- Tenere distinti il ruolo di migrazione e quello di servizio in produzione.
BEGIN;

CREATE SCHEMA myllo_v1;
SET LOCAL search_path TO myllo_v1, pg_catalog;

CREATE TABLE workspace (
    id uuid PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now(),
    recovery_epoch uuid NOT NULL DEFAULT gen_random_uuid(),
    -- The API locks this row, allocates a contiguous range and writes the feed
    -- in the same transaction. Sequences allocated before commits are not cursors.
    last_change bigint NOT NULL DEFAULT 0 CHECK (last_change >= 0),
    first_retained_change bigint NOT NULL DEFAULT 1 CHECK (first_retained_change > 0),
    CHECK (first_retained_change <= last_change + 1)
);

CREATE TABLE principal (
    id uuid PRIMARY KEY
);

CREATE TABLE login_identity (
    issuer text NOT NULL,
    subject text NOT NULL,
    principal_id uuid NOT NULL REFERENCES principal,
    PRIMARY KEY (issuer, subject)
);

CREATE TABLE workspace_member (
    workspace_id uuid NOT NULL REFERENCES workspace,
    principal_id uuid NOT NULL REFERENCES principal,
    role text NOT NULL CHECK (role = 'owner'),
    revoked_at timestamptz,
    PRIMARY KEY (workspace_id, principal_id)
);
CREATE UNIQUE INDEX one_active_owner ON workspace_member (workspace_id)
    WHERE role = 'owner' AND revoked_at IS NULL;

-- Common state stores versioned JSON validated against domain-v1.schema.json.
-- Relationships that authorize or join workspaces have explicit columns.
-- Top-level text search must be profiled before adding specialized indexes.
CREATE TABLE domain_record (
    workspace_id uuid NOT NULL REFERENCES workspace,
    entity text NOT NULL CHECK (entity IN
        ('party','job','enquiry','price_item','pdf_style','clause','business_settings','quote','draft','action')),
    id uuid NOT NULL,
    version bigint NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
    data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
    party_id uuid,
    party_type text GENERATED ALWAYS AS ('party'::text) STORED,
    job_id uuid,
    job_type text GENERATED ALWAYS AS ('job'::text) STORED,
    quote_id uuid,
    quote_type text GENERATED ALWAYS AS ('quote'::text) STORED,
    deleted_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, entity, id),
    FOREIGN KEY (workspace_id, party_type, party_id)
        REFERENCES domain_record (workspace_id, entity, id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY (workspace_id, job_type, job_id)
        REFERENCES domain_record (workspace_id, entity, id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY (workspace_id, quote_type, quote_id)
        REFERENCES domain_record (workspace_id, entity, id) DEFERRABLE INITIALLY DEFERRED,
    CHECK (party_id IS NOT DISTINCT FROM (data->>'partyId')::uuid),
    CHECK (job_id IS NOT DISTINCT FROM (data->>'jobId')::uuid),
    CHECK (quote_id IS NOT DISTINCT FROM (data->>'quoteId')::uuid),
    CHECK (party_id IS NULL OR entity = 'job'),
    CHECK ((job_id IS NOT NULL) = (entity IN ('quote','enquiry','action'))),
    CHECK ((quote_id IS NOT NULL) = (entity = 'draft'))
);
CREATE UNIQUE INDEX one_live_draft ON domain_record (workspace_id, quote_id)
    WHERE entity = 'draft' AND deleted_at IS NULL;
CREATE INDEX records_by_job ON domain_record (workspace_id, job_id, updated_at DESC)
    WHERE job_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX records_by_type ON domain_record (workspace_id, entity, updated_at DESC)
    WHERE deleted_at IS NULL;

CREATE TABLE record_field_version (
    workspace_id uuid NOT NULL,
    entity text NOT NULL,
    record_id uuid NOT NULL,
    field_path text NOT NULL CHECK (length(field_path) BETWEEN 1 AND 200),
    changed_in_version bigint NOT NULL CHECK (changed_in_version > 0),
    PRIMARY KEY (workspace_id, entity, record_id, field_path),
    FOREIGN KEY (workspace_id, entity, record_id) REFERENCES domain_record ON DELETE CASCADE
);

CREATE TABLE association_intent (
    workspace_id uuid NOT NULL REFERENCES workspace,
    id uuid NOT NULL,
    local_profile_id uuid NOT NULL,
    device_id uuid NOT NULL,
    recovery_epoch uuid NOT NULL,
    selection_hash text NOT NULL CHECK (selection_hash ~ '^[0-9a-f]{64}$'),
    participant_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz,
    PRIMARY KEY (workspace_id,id),
    FOREIGN KEY (workspace_id,participant_id) REFERENCES workspace_member,
    UNIQUE (workspace_id,local_profile_id,device_id,recovery_epoch,selection_hash)
);

CREATE TABLE association_item (
    workspace_id uuid NOT NULL,
    association_id uuid NOT NULL,
    item_kind text NOT NULL CHECK (item_kind IN ('record','revision','activity','asset','document')),
    item_id uuid NOT NULL,
    content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
    committed_at timestamptz,
    PRIMARY KEY (workspace_id,association_id,item_kind,item_id),
    UNIQUE (workspace_id,association_id,item_kind,item_id,content_sha256),
    FOREIGN KEY (workspace_id,association_id) REFERENCES association_intent
);

CREATE TABLE artifact (
    workspace_id uuid NOT NULL REFERENCES workspace,
    id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('quote_pdf','private_room_photo','business_logo')),
    media_type text NOT NULL,
    staging_key text NOT NULL UNIQUE,
    sealed_key text,
    sealed_version text CHECK (length(sealed_version) > 0),
    sealed_at timestamptz,
    association_id uuid,
    import_kind text GENERATED ALWAYS AS (
        CASE WHEN kind = 'quote_pdf' THEN 'document'::text ELSE 'asset'::text END
    ) STORED,
    sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    byte_count integer NOT NULL CHECK (byte_count BETWEEN 1 AND 20000000),
    state text NOT NULL CHECK (state IN ('awaiting_bytes','verified','tombstoned')),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id,id,kind,sha256,byte_count,sealed_version),
    UNIQUE (sealed_key,sealed_version),
    FOREIGN KEY (workspace_id,association_id,import_kind,id,sha256)
        REFERENCES association_item (workspace_id,association_id,item_kind,item_id,content_sha256),
    CHECK ((sealed_key IS NULL) = (sealed_version IS NULL)),
    CHECK ((sealed_key IS NULL) = (sealed_at IS NULL)),
    CHECK (state <> 'verified' OR sealed_version IS NOT NULL),
    CHECK (sealed_key IS NULL OR sealed_key <> staging_key),
    CHECK (
        (kind = 'quote_pdf' AND media_type = 'application/pdf')
        OR
        (kind IN ('private_room_photo','business_logo')
          AND media_type IN ('image/jpeg','image/png','image/webp')
          AND byte_count <= 10000000)
    )
);

CREATE TABLE quote_revision (
    workspace_id uuid NOT NULL,
    quote_id uuid NOT NULL,
    quote_type text GENERATED ALWAYS AS ('quote'::text) STORED,
    id uuid NOT NULL,
    base_revision_id uuid,
    -- Historical references may repeat because they originate from a separate system.
    document_reference text CHECK (length(document_reference) BETWEEN 1 AND 512),
    origin text NOT NULL DEFAULT 'myllo' CHECK (origin IN ('myllo','legacy')),
    document_id uuid,
    document_kind text GENERATED ALWAYS AS ('quote_pdf'::text) STORED,
    document_sha256 text,
    document_bytes integer,
    sealed_version text,
    renderer_version text,
    snapshot_sha256 text CHECK (snapshot_sha256 ~ '^[0-9a-f]{64}$'),
    render_request_sha256 text CHECK (render_request_sha256 ~ '^[0-9a-f]{64}$'),
    media_set_sha256 text CHECK (media_set_sha256 ~ '^[0-9a-f]{64}$'),
    snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
    calculation_version text,
    created_at timestamptz,
    PRIMARY KEY (workspace_id, quote_id, id),
    UNIQUE (workspace_id, id),
    UNIQUE (workspace_id,quote_id,id,sealed_version,renderer_version,snapshot_sha256,document_sha256,render_request_sha256,media_set_sha256),
    FOREIGN KEY (workspace_id, quote_type, quote_id) REFERENCES domain_record (workspace_id,entity,id),
    FOREIGN KEY (workspace_id, quote_id, base_revision_id) REFERENCES quote_revision,
    FOREIGN KEY (workspace_id,document_id,document_kind,document_sha256,document_bytes,sealed_version)
        REFERENCES artifact (workspace_id,id,kind,sha256,byte_count,sealed_version),
    CHECK (base_revision_id IS DISTINCT FROM id),
    CHECK ((document_id IS NULL) = (document_sha256 IS NULL)),
    CHECK ((document_id IS NULL) = (document_bytes IS NULL)),
    CHECK ((document_id IS NULL) = (sealed_version IS NULL)),
    CHECK (origin = 'legacy' OR (document_id IS NOT NULL AND document_reference IS NOT NULL
        AND length(document_reference) <= 50 AND calculation_version IS NOT NULL AND created_at IS NOT NULL
        AND renderer_version IS NOT NULL AND snapshot_sha256 IS NOT NULL
        AND render_request_sha256 IS NOT NULL AND media_set_sha256 IS NOT NULL))
);
CREATE UNIQUE INDEX one_document_reference
    ON quote_revision (workspace_id, document_reference) WHERE origin = 'myllo';
CREATE UNIQUE INDEX one_document_binding
    ON quote_revision (workspace_id, document_id) WHERE document_id IS NOT NULL;

-- A provider must also enforce the sealed object's immutability outside PostgreSQL.
CREATE FUNCTION keep_sealed_artifact_identity() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF (OLD.state = 'tombstoned' AND NEW.state <> OLD.state)
        OR (OLD.state = 'verified' AND NEW.state = 'awaiting_bytes')
        OR (OLD.sealed_version IS NOT NULL AND (
            NEW.workspace_id, NEW.id, NEW.staging_key,
            NEW.sealed_key, NEW.sealed_version, NEW.sealed_at, NEW.sha256,
            NEW.byte_count, NEW.media_type, NEW.kind, NEW.association_id
        ) IS DISTINCT FROM (
            OLD.workspace_id, OLD.id, OLD.staging_key,
            OLD.sealed_key, OLD.sealed_version, OLD.sealed_at, OLD.sha256,
            OLD.byte_count, OLD.media_type, OLD.kind, OLD.association_id
        )) THEN
        RAISE EXCEPTION 'sealed artifact identity is immutable' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER keep_sealed_artifact_identity
    BEFORE UPDATE ON artifact
    FOR EACH ROW EXECUTE FUNCTION keep_sealed_artifact_identity();

-- Only a trusted verifier can create this row after comparing sealed bytes against
-- a replay of the exact approved projection. It is not created by revision.capture.
CREATE TABLE publication_attestation (
    workspace_id uuid NOT NULL,
    quote_id uuid NOT NULL,
    revision_id uuid NOT NULL,
    sealed_version text NOT NULL,
    renderer_version text NOT NULL,
    snapshot_sha256 text NOT NULL,
    pdf_sha256 text NOT NULL,
    render_request_sha256 text NOT NULL,
    media_set_sha256 text NOT NULL,
    verified_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id,quote_id,revision_id),
    FOREIGN KEY (workspace_id,quote_id,revision_id,sealed_version,renderer_version,snapshot_sha256,pdf_sha256,render_request_sha256,media_set_sha256)
        REFERENCES quote_revision
           (workspace_id,quote_id,id,sealed_version,renderer_version,snapshot_sha256,document_sha256,render_request_sha256,media_set_sha256)
);

-- The current commercial revision is distinct from a link and from a draft.
CREATE TABLE quote_commercial_head (
    workspace_id uuid NOT NULL,
    quote_id uuid NOT NULL,
    quote_type text GENERATED ALWAYS AS ('quote'::text) STORED,
    revision_id uuid,
    version bigint NOT NULL DEFAULT 0 CHECK (version BETWEEN 0 AND 9007199254740991),
    PRIMARY KEY (workspace_id,quote_id),
    FOREIGN KEY (workspace_id,quote_type,quote_id) REFERENCES domain_record (workspace_id,entity,id),
    FOREIGN KEY (workspace_id,quote_id,revision_id) REFERENCES quote_revision
);

CREATE TABLE quote_access_head (
    workspace_id uuid NOT NULL,
    quote_id uuid NOT NULL,
    quote_type text GENERATED ALWAYS AS ('quote'::text) STORED,
    version bigint NOT NULL DEFAULT 0 CHECK (version BETWEEN 0 AND 9007199254740991),
    PRIMARY KEY (workspace_id,quote_id),
    FOREIGN KEY (workspace_id,quote_type,quote_id) REFERENCES domain_record (workspace_id,entity,id)
);

CREATE TABLE customer_access (
    workspace_id uuid NOT NULL,
    quote_id uuid NOT NULL,
    id uuid NOT NULL,
    revision_id uuid NOT NULL,
    key_version smallint NOT NULL CHECK (key_version > 0),
    token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    PRIMARY KEY (workspace_id, quote_id, id),
    FOREIGN KEY (workspace_id, quote_id) REFERENCES quote_access_head,
    FOREIGN KEY (workspace_id, quote_id, revision_id) REFERENCES publication_attestation,
    CHECK (expires_at > created_at),
    CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);
CREATE UNIQUE INDEX one_non_revoked_link ON customer_access (workspace_id,quote_id) WHERE revoked_at IS NULL;

CREATE TABLE work_activity (
    workspace_id uuid NOT NULL,
    id uuid NOT NULL,
    job_id uuid NOT NULL,
    job_type text GENERATED ALWAYS AS ('job'::text) STORED,
    quote_id uuid,
    revision_id uuid,
    actor_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('enquiry_contacted','send_confirmed','outcome_recorded','outcome_corrected')),
    correction_of uuid,
    body jsonb NOT NULL CHECK (jsonb_typeof(body) = 'object'),
    occurred_at timestamptz NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id,id),
    FOREIGN KEY (workspace_id,actor_id) REFERENCES workspace_member,
    FOREIGN KEY (workspace_id,job_type,job_id) REFERENCES domain_record (workspace_id,entity,id),
    FOREIGN KEY (workspace_id,quote_id,revision_id) REFERENCES quote_revision MATCH SIMPLE,
    FOREIGN KEY (workspace_id,correction_of) REFERENCES work_activity,
    CHECK ((quote_id IS NULL) = (revision_id IS NULL)),
    CHECK (kind = 'enquiry_contacted' OR revision_id IS NOT NULL),
    CHECK ((kind = 'outcome_corrected') = (correction_of IS NOT NULL)),
    CHECK (correction_of IS DISTINCT FROM id)
);
CREATE INDEX work_activity_by_job ON work_activity (workspace_id,job_id,occurred_at DESC);
CREATE INDEX work_activity_by_revision ON work_activity (workspace_id,quote_id,revision_id)
    WHERE revision_id IS NOT NULL;

CREATE TABLE command_receipt (
    workspace_id uuid NOT NULL REFERENCES workspace,
    operation_id uuid NOT NULL,
    recovery_epoch uuid NOT NULL,
    operation_family text NOT NULL,
    request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    receipt jsonb NOT NULL CHECK (jsonb_typeof(receipt) = 'object'),
    committed_through bigint,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id,operation_id),
    UNIQUE (workspace_id,recovery_epoch,operation_id),
    CHECK (committed_through IS NULL OR committed_through >= 0)
);

CREATE TABLE change_commit (
    workspace_id uuid NOT NULL,
    recovery_epoch uuid NOT NULL,
    operation_id uuid NOT NULL,
    first_sequence bigint NOT NULL CHECK (first_sequence > 0),
    through_sequence bigint NOT NULL CHECK (through_sequence >= first_sequence),
    PRIMARY KEY (workspace_id,recovery_epoch,operation_id),
    UNIQUE (workspace_id,recovery_epoch,first_sequence),
    UNIQUE (workspace_id,recovery_epoch,through_sequence),
    FOREIGN KEY (workspace_id,recovery_epoch,operation_id) REFERENCES command_receipt (workspace_id,recovery_epoch,operation_id)
        DEFERRABLE INITIALLY DEFERRED,
    CHECK (through_sequence - first_sequence < 500)
);

CREATE TABLE change_event (
    workspace_id uuid NOT NULL REFERENCES workspace,
    recovery_epoch uuid NOT NULL,
    sequence bigint NOT NULL CHECK (sequence > 0),
    operation_id uuid NOT NULL,
    schema_version smallint NOT NULL DEFAULT 1 CHECK (schema_version = 1),
    event jsonb NOT NULL CHECK (jsonb_typeof(event) = 'object'),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id,recovery_epoch,sequence),
    FOREIGN KEY (workspace_id,recovery_epoch,operation_id) REFERENCES change_commit
        DEFERRABLE INITIALLY DEFERRED
);

-- Transaction-local workspace context is set by the service after verified
-- authorization. No BYPASSRLS role is used for application queries. An isolated
-- endpoint with minimal rights resolves a public token before any PDF fetch.
DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'workspace_member','domain_record','record_field_version','artifact','quote_revision',
    'quote_commercial_head','quote_access_head','customer_access','work_activity','association_intent','association_item',
    'publication_attestation','command_receipt','change_commit','change_event'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format('CREATE POLICY workspace_scope ON %I USING (
      workspace_id::text = current_setting(''app.workspace_id'', true)
    ) WITH CHECK (
      workspace_id::text = current_setting(''app.workspace_id'', true)
    )', table_name);
  END LOOP;
END
$$;

COMMIT;
