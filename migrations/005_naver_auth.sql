ALTER TABLE user_identities
  DROP CONSTRAINT identity_provider_check,
  DROP CONSTRAINT identity_scope_check,
  ADD CONSTRAINT identity_provider_check CHECK (provider IN ('LOGIN_ID', 'GOOGLE', 'NAVER')),
  ADD CONSTRAINT identity_scope_check CHECK (
    (provider='LOGIN_ID' AND room_id IS NOT NULL AND expires_at IS NOT NULL AND provider_subject ~ '^[a-z0-9_]{4,30}$')
    OR (provider IN ('GOOGLE', 'NAVER') AND room_id IS NULL AND expires_at IS NULL)
  );

CREATE UNIQUE INDEX identities_naver_subject_key ON user_identities(provider_subject) WHERE provider='NAVER';
CREATE UNIQUE INDEX identities_naver_user_key ON user_identities(user_id) WHERE provider='NAVER';

ALTER TABLE sessions
  DROP CONSTRAINT session_method_check,
  DROP CONSTRAINT session_identity_check,
  ADD CONSTRAINT session_method_check CHECK (auth_method IN ('LOGIN_ID', 'GOOGLE', 'NAVER', 'GUEST_LEGACY')),
  ADD CONSTRAINT session_identity_check CHECK (
    (auth_method='GUEST_LEGACY' AND auth_identity_id IS NULL)
    OR (auth_method IN ('LOGIN_ID', 'GOOGLE', 'NAVER') AND auth_identity_id IS NOT NULL)
  );
