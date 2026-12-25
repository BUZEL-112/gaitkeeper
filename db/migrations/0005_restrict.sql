-- Restrictions only.

-- Postgres lets everyone run a new function by default; close that.
REVOKE ALL ON SCHEMA agentdet FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA agentdet FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA agentdet FROM PUBLIC;

-- Supabase's web API roles. A project can be set up to give them rights on every new object, so take those away by name.
DO $$
DECLARE r text;
BEGIN
  FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role') LOOP
    EXECUTE format('REVOKE ALL ON SCHEMA agentdet FROM %I', r);
    EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA agentdet FROM %I', r);
    EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA agentdet FROM %I', r);
    EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA agentdet FROM %I', r);
  END LOOP;
END $$;

-- Second barrier: even a role that is granted a table by mistake sees no rows without a policy from 0004.
-- It does not bind the owner, or roles with BYPASSRLS such as Supabase's service_role: for those the missing grants are the wall.
ALTER TABLE agentdet.sites             ENABLE ROW LEVEL SECURITY;
ALTER TABLE agentdet.sessions          ENABLE ROW LEVEL SECURITY;
ALTER TABLE agentdet.batches           ENABLE ROW LEVEL SECURITY;
ALTER TABLE agentdet.events            ENABLE ROW LEVEL SECURITY;
ALTER TABLE agentdet.runs              ENABLE ROW LEVEL SECURITY;
ALTER TABLE agentdet.session_runs      ENABLE ROW LEVEL SECURITY;
ALTER TABLE agentdet.schema_migrations ENABLE ROW LEVEL SECURITY;
