-- UUIDs are assigned by the application; no PostgreSQL extension is required.
CREATE TABLE users (
  id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE user_identities (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('LOCAL', 'GOOGLE')),
  provider_subject text NOT NULL CHECK (length(btrim(provider_subject)) > 0),
  password_hash text,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (provider, provider_subject),
  UNIQUE (user_id, provider),
  UNIQUE (user_id, id, provider),
  CHECK ((provider = 'LOCAL' AND password_hash IS NOT NULL AND length(btrim(password_hash)) > 0)
      OR (provider = 'GOOGLE' AND password_hash IS NULL))
);

CREATE TABLE sessions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  auth_method text NOT NULL CHECK (auth_method IN ('GUEST', 'LOCAL', 'GOOGLE')),
  auth_identity_id uuid,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_at timestamptz,
  CHECK (expires_at > created_at),
  CHECK ((auth_method = 'GUEST' AND auth_identity_id IS NULL)
      OR (auth_method IN ('LOCAL', 'GOOGLE') AND auth_identity_id IS NOT NULL)),
  FOREIGN KEY (user_id, auth_identity_id, auth_method)
    REFERENCES user_identities(user_id, id, provider) ON DELETE CASCADE
);
CREATE INDEX sessions_expires_at_idx ON sessions(expires_at);

CREATE TABLE rooms (
  id uuid PRIMARY KEY,
  invite_code varchar(5) NOT NULL UNIQUE CHECK (invite_code ~ '^[A-Z0-9]{5}$'),
  owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  title varchar(80) NOT NULL CHECK (length(btrim(title)) > 0),
  reason text CHECK (reason IS NULL OR length(reason) <= 1000),
  anonymity_policy text NOT NULL DEFAULT 'OPTIONAL'
    CHECK (anonymity_policy IN ('REQUIRED', 'OPTIONAL', 'DISABLED')),
  participant_auth_level text NOT NULL DEFAULT 'LENIENT'
    CHECK (participant_auth_level IN ('LENIENT', 'STRICT')),
  suggestion_limit integer NOT NULL DEFAULT 10 CHECK (suggestion_limit BETWEEN 1 AND 100),
  result_email text NOT NULL CHECK (length(btrim(result_email)) > 0),
  expires_at timestamptz NOT NULL,
  retention_expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED')),
  settings_version integer NOT NULL DEFAULT 1 CHECK (settings_version >= 1),
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  closed_at timestamptz,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '7 days'),
  CHECK (retention_expires_at = expires_at + interval '7 days'),
  CHECK ((status = 'OPEN' AND closed_at IS NULL)
      OR (status = 'CLOSED' AND closed_at IS NOT NULL AND closed_at >= expires_at))
);
CREATE INDEX rooms_open_expiry_idx ON rooms(expires_at) WHERE status = 'OPEN';
CREATE INDEX rooms_retention_idx ON rooms(retention_expires_at);

CREATE TABLE room_participants (
  id uuid PRIMARY KEY,
  room_id uuid NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  nickname varchar(20) NOT NULL CHECK (length(btrim(nickname)) BETWEEN 2 AND 20),
  nickname_key text NOT NULL CHECK (length(btrim(nickname_key)) > 0),
  joined_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (room_id, user_id),
  UNIQUE (room_id, nickname_key),
  UNIQUE (room_id, id)
);

CREATE FUNCTION prevent_nickname_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.nickname IS DISTINCT FROM OLD.nickname OR NEW.nickname_key IS DISTINCT FROM OLD.nickname_key THEN
    RAISE EXCEPTION 'Participant nickname cannot be changed' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER room_participants_fixed_nickname
  BEFORE UPDATE OF nickname, nickname_key ON room_participants
  FOR EACH ROW EXECUTE FUNCTION prevent_nickname_change();

CREATE TABLE candidates (
  id uuid PRIMARY KEY,
  room_id uuid NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  participant_id uuid NOT NULL,
  address text NOT NULL CHECK (length(btrim(address)) > 0),
  address_detail text,
  place_name varchar(100),
  recommendation_reason text CHECK (recommendation_reason IS NULL OR length(recommendation_reason) <= 1000),
  latitude numeric(10,7) NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude numeric(10,7) NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  source text NOT NULL CHECK (source IN ('KAKAO', 'MANUAL')),
  kakao_place_id text,
  category_name text,
  dedup_key text NOT NULL CHECK (length(btrim(dedup_key)) > 0),
  is_anonymous boolean NOT NULL,
  recommender_name varchar(20),
  client_request_id uuid NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  deleted_at timestamptz,
  UNIQUE (participant_id, client_request_id),
  UNIQUE (room_id, id),
  FOREIGN KEY (room_id, participant_id) REFERENCES room_participants(room_id, id)
    DEFERRABLE INITIALLY DEFERRED,
  CHECK ((is_anonymous AND recommender_name IS NULL)
      OR (NOT is_anonymous AND recommender_name IS NOT NULL AND length(btrim(recommender_name)) > 0)),
  CHECK ((source = 'KAKAO' AND kakao_place_id IS NOT NULL AND length(btrim(kakao_place_id)) > 0)
      OR (source = 'MANUAL' AND kakao_place_id IS NULL))
);
CREATE INDEX candidates_active_room_idx ON candidates(room_id, created_at) WHERE deleted_at IS NULL;
CREATE INDEX candidates_active_participant_idx ON candidates(room_id, participant_id, created_at) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX candidates_active_dedup_idx ON candidates(room_id, dedup_key) WHERE deleted_at IS NULL;

CREATE TABLE votes (
  id uuid PRIMARY KEY,
  room_id uuid NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  candidate_id uuid NOT NULL,
  participant_id uuid NOT NULL,
  value smallint NOT NULL CHECK (value IN (-1, 0, 1)),
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (candidate_id, participant_id),
  FOREIGN KEY (room_id, candidate_id) REFERENCES candidates(room_id, id)
    DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (room_id, participant_id) REFERENCES room_participants(room_id, id)
    DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX votes_candidate_counts_idx ON votes(room_id, candidate_id, value);
CREATE INDEX votes_participant_idx ON votes(room_id, participant_id);

CREATE TABLE room_settings_history (
  id uuid PRIMARY KEY,
  room_id uuid NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  changed_by_user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  version integer NOT NULL CHECK (version >= 1),
  changes jsonb NOT NULL CHECK (jsonb_typeof(changes) = 'object'),
  result_email_changed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (room_id, version)
);

CREATE TABLE room_results (
  id uuid PRIMARY KEY,
  room_id uuid NOT NULL UNIQUE REFERENCES rooms(id) ON DELETE CASCADE,
  room_title varchar(80) NOT NULL,
  invite_code varchar(5) NOT NULL CHECK (invite_code ~ '^[A-Z0-9]{5}$'),
  room_reason text,
  anonymity_policy text NOT NULL CHECK (anonymity_policy IN ('REQUIRED', 'OPTIONAL', 'DISABLED')),
  participant_auth_level text NOT NULL CHECK (participant_auth_level IN ('LENIENT', 'STRICT')),
  suggestion_limit integer NOT NULL CHECK (suggestion_limit BETWEEN 1 AND 100),
  room_created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  finalized_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  access_expires_at timestamptz NOT NULL,
  participant_count integer NOT NULL CHECK (participant_count >= 0),
  voter_count integer NOT NULL CHECK (voter_count >= 0 AND voter_count <= participant_count),
  candidate_count integer NOT NULL CHECK (candidate_count >= 0),
  total_up_count integer NOT NULL CHECK (total_up_count >= 0),
  total_down_count integer NOT NULL CHECK (total_down_count >= 0),
  selection_rule text NOT NULL DEFAULT 'UP_ONLY_SHARED_WINNERS_V1',
  selection_status text NOT NULL CHECK (selection_status IN ('SELECTED', 'TIED', 'NO_CANDIDATES', 'NO_UPVOTES')),
  report_schema_version integer NOT NULL DEFAULT 1 CHECK (report_schema_version >= 1),
  delivery_email text NOT NULL CHECK (length(btrim(delivery_email)) > 0),
  CHECK (access_expires_at = expires_at + interval '7 days'),
  CHECK (finalized_at >= expires_at),
  CHECK ((selection_status = 'NO_CANDIDATES' AND candidate_count = 0 AND total_up_count = 0 AND total_down_count = 0)
      OR (selection_status = 'NO_UPVOTES' AND candidate_count > 0 AND total_up_count = 0)
      OR (selection_status IN ('SELECTED', 'TIED') AND candidate_count > 0 AND total_up_count > 0))
);

CREATE TABLE result_candidates (
  id uuid PRIMARY KEY,
  result_id uuid NOT NULL REFERENCES room_results(id) ON DELETE CASCADE,
  candidate_id uuid NOT NULL REFERENCES candidates(id) DEFERRABLE INITIALLY DEFERRED,
  rank integer NOT NULL CHECK (rank >= 1),
  display_order integer NOT NULL CHECK (display_order >= 1),
  up_count integer NOT NULL CHECK (up_count >= 0),
  down_count integer NOT NULL CHECK (down_count >= 0),
  is_selected boolean NOT NULL,
  address text NOT NULL CHECK (length(btrim(address)) > 0),
  address_detail text,
  place_name varchar(100),
  recommendation_reason text,
  latitude numeric(10,7) NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude numeric(10,7) NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  kakao_place_id text,
  is_anonymous boolean NOT NULL,
  display_recommender_name varchar(20) NOT NULL CHECK (length(btrim(display_recommender_name)) > 0),
  candidate_created_at timestamptz NOT NULL,
  UNIQUE (result_id, candidate_id),
  UNIQUE (result_id, display_order),
  CHECK (NOT is_anonymous OR display_recommender_name = '익명'),
  CHECK (NOT is_selected OR up_count > 0)
);

CREATE FUNCTION prevent_result_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Finalized result snapshots cannot be updated' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER room_results_immutable BEFORE UPDATE ON room_results
  FOR EACH ROW EXECUTE FUNCTION prevent_result_update();
CREATE TRIGGER result_candidates_immutable BEFORE UPDATE ON result_candidates
  FOR EACH ROW EXECUTE FUNCTION prevent_result_update();

CREATE TABLE mail_jobs (
  id uuid PRIMARY KEY,
  result_id uuid NOT NULL UNIQUE REFERENCES room_results(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'PROCESSING', 'RETRY_WAIT', 'SENT', 'FAILED', 'EXPIRED')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  locked_until timestamptz,
  lock_token uuid,
  message_id text NOT NULL UNIQUE CHECK (length(btrim(message_id)) > 0),
  provider_message_id text,
  last_error_code text,
  last_error_message text,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  sent_at timestamptz,
  CHECK ((status = 'PROCESSING' AND locked_until IS NOT NULL AND lock_token IS NOT NULL)
      OR (status <> 'PROCESSING' AND locked_until IS NULL AND lock_token IS NULL)),
  CHECK ((status = 'SENT' AND sent_at IS NOT NULL) OR (status <> 'SENT' AND sent_at IS NULL))
);
CREATE INDEX mail_jobs_pending_idx ON mail_jobs(next_attempt_at) WHERE status IN ('PENDING', 'RETRY_WAIT');
CREATE INDEX mail_jobs_lock_expiry_idx ON mail_jobs(locked_until) WHERE status = 'PROCESSING';
