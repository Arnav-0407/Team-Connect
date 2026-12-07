BEGIN;

CREATE SCHEMA IF NOT EXISTS team_connect_storage;
REVOKE ALL ON SCHEMA team_connect_storage FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE IF NOT EXISTS team_connect_storage.state (
  id integer PRIMARY KEY CHECK (id = 1),
  workspace bytea,
  access_requests bytea,
  feedback bytea,
  rate_limits jsonb NOT NULL DEFAULT '{}'::jsonb
);
ALTER TABLE team_connect_storage.state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON team_connect_storage.state FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO team_connect_storage.state (id) VALUES (1) ON CONFLICT DO NOTHING;

COMMIT;
