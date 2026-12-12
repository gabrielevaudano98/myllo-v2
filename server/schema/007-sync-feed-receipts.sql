-- Tie each feed group to the applied receipt for the same operation and boundary.
BEGIN;

ALTER TABLE myllo_v1.command_receipt
    ADD CONSTRAINT command_receipt_feed_requires_applied
        CHECK (committed_through IS NULL OR (receipt->>'status') IS NOT DISTINCT FROM 'applied'),
    ADD CONSTRAINT command_receipt_pdf_claim_has_no_feed
        CHECK (committed_through IS NULL OR operation_family NOT IN ('pdf_upload_reserve','pdf_upload_complete')),
    ADD CONSTRAINT command_receipt_feed_boundary
        UNIQUE (workspace_id, recovery_epoch, operation_id, committed_through);

ALTER TABLE myllo_v1.change_commit
    ADD CONSTRAINT change_commit_applied_receipt
        FOREIGN KEY (workspace_id, recovery_epoch, operation_id, through_sequence)
        REFERENCES myllo_v1.command_receipt (workspace_id, recovery_epoch, operation_id, committed_through)
        DEFERRABLE INITIALLY DEFERRED;

COMMIT;
