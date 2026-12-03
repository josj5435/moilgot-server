ALTER TABLE rooms ADD COLUMN candidate_review_required boolean NOT NULL DEFAULT false;

ALTER TABLE candidates
  ADD COLUMN review_status text NOT NULL DEFAULT 'APPROVED',
  ADD COLUMN reviewed_by uuid,
  ADD COLUMN reviewed_at timestamptz,
  ADD CONSTRAINT candidate_review_status_check CHECK (review_status IN ('PENDING', 'APPROVED', 'REJECTED')),
  ADD CONSTRAINT candidate_review_audit_check CHECK (
    (reviewed_by IS NULL AND reviewed_at IS NULL AND review_status <> 'REJECTED')
    OR (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_status <> 'PENDING')
  ),
  ADD CONSTRAINT candidate_reviewer_in_room FOREIGN KEY (room_id, reviewed_by)
    REFERENCES room_participants(room_id, id) DEFERRABLE INITIALLY DEFERRED;

DROP INDEX candidates_active_dedup_idx;
CREATE UNIQUE INDEX candidates_active_dedup_idx ON candidates(room_id, dedup_key)
  WHERE deleted_at IS NULL AND review_status <> 'REJECTED';
