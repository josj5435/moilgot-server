-- Existing rooms and finalized reports keep their previous private voting behavior.
ALTER TABLE rooms ADD COLUMN vote_visibility text NOT NULL DEFAULT 'PRIVATE'
  CHECK (vote_visibility IN ('PUBLIC', 'PRIVATE'));
ALTER TABLE room_results ADD COLUMN vote_visibility text NOT NULL DEFAULT 'PRIVATE'
  CHECK (vote_visibility IN ('PUBLIC', 'PRIVATE'));
ALTER TABLE result_candidates ADD COLUMN up_voter_names text[] NOT NULL DEFAULT '{}';
ALTER TABLE result_candidates ADD COLUMN down_voter_names text[] NOT NULL DEFAULT '{}';
