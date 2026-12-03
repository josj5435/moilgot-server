-- Preserve room/participant/candidate/vote IDs while replacing global passwords.
ALTER TABLE sessions DROP CONSTRAINT sessions_user_id_auth_identity_id_auth_method_fkey;
ALTER TABLE sessions DROP CONSTRAINT sessions_auth_method_check;
ALTER TABLE sessions DROP CONSTRAINT sessions_check1;
ALTER TABLE user_identities DROP CONSTRAINT user_identities_provider_check;
ALTER TABLE user_identities DROP CONSTRAINT user_identities_check;
ALTER TABLE user_identities DROP CONSTRAINT user_identities_provider_provider_subject_key;
ALTER TABLE user_identities DROP CONSTRAINT user_identities_user_id_provider_key;
ALTER TABLE user_identities ADD COLUMN room_id uuid REFERENCES rooms(id) ON DELETE CASCADE;
ALTER TABLE user_identities ADD COLUMN expires_at timestamptz;

-- Old sessions remain usable only for authenticated migration/Google linking.
UPDATE sessions SET auth_method='GUEST_LEGACY',auth_identity_id=NULL WHERE auth_method IN ('GUEST','LOCAL');
INSERT INTO user_identities (id,user_id,provider,provider_subject,room_id,expires_at,created_at,last_used_at)
SELECT md5(i.id::text || r.id::text)::uuid,i.user_id,'LOGIN_ID',i.provider_subject,r.id,r.retention_expires_at,i.created_at,i.last_used_at
FROM user_identities i JOIN rooms r ON r.owner_user_id=i.user_id OR EXISTS
  (SELECT 1 FROM room_participants p WHERE p.room_id=r.id AND p.user_id=i.user_id)
WHERE i.provider='LOCAL' AND r.retention_expires_at>clock_timestamp();
DELETE FROM user_identities WHERE provider='LOCAL';
ALTER TABLE user_identities DROP COLUMN password_hash;
ALTER TABLE user_identities ADD CONSTRAINT identity_provider_check CHECK (provider IN ('LOGIN_ID','GOOGLE'));
ALTER TABLE user_identities ADD CONSTRAINT identity_scope_check CHECK
  ((provider='LOGIN_ID' AND room_id IS NOT NULL AND expires_at IS NOT NULL AND provider_subject ~ '^[a-z0-9_]{4,30}$')
  OR (provider='GOOGLE' AND room_id IS NULL AND expires_at IS NULL));
CREATE UNIQUE INDEX identities_room_username_key ON user_identities(room_id,provider_subject) WHERE provider='LOGIN_ID';
CREATE UNIQUE INDEX identities_room_user_key ON user_identities(room_id,user_id) WHERE provider='LOGIN_ID';
CREATE UNIQUE INDEX identities_google_subject_key ON user_identities(provider_subject) WHERE provider='GOOGLE';
CREATE UNIQUE INDEX identities_google_user_key ON user_identities(user_id) WHERE provider='GOOGLE';
CREATE INDEX identities_expiry_idx ON user_identities(expires_at) WHERE provider='LOGIN_ID';
CREATE INDEX participants_user_rooms_idx ON room_participants(user_id,room_id);
ALTER TABLE sessions ADD CONSTRAINT session_method_check CHECK (auth_method IN ('LOGIN_ID','GOOGLE','GUEST_LEGACY'));
ALTER TABLE sessions ADD CONSTRAINT session_identity_check CHECK
  ((auth_method='GUEST_LEGACY' AND auth_identity_id IS NULL) OR (auth_method IN ('LOGIN_ID','GOOGLE') AND auth_identity_id IS NOT NULL));
ALTER TABLE sessions ADD CONSTRAINT sessions_identity_fkey FOREIGN KEY (user_id,auth_identity_id,auth_method)
  REFERENCES user_identities(user_id,id,provider) ON DELETE CASCADE ON UPDATE CASCADE;

-- A deadline edit updates every ID and linked session in the same transaction.
CREATE FUNCTION sync_room_identity_expiry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE user_identities SET expires_at=NEW.retention_expires_at WHERE room_id=NEW.id AND provider='LOGIN_ID';
  DELETE FROM sessions s USING user_identities i
    WHERE s.auth_identity_id=i.id AND i.room_id=NEW.id AND NEW.retention_expires_at<=s.created_at;
  UPDATE sessions s SET expires_at=LEAST(s.created_at+interval '30 days',NEW.retention_expires_at)
    FROM user_identities i WHERE s.auth_identity_id=i.id AND i.room_id=NEW.id;
  RETURN NEW;
END;
$$;
CREATE TRIGGER rooms_identity_expiry AFTER UPDATE OF retention_expires_at ON rooms
  FOR EACH ROW EXECUTE FUNCTION sync_room_identity_expiry();
