-- Grants and row policies: what each role may do. Restrictions are in 0005.
-- Ingest gets no SELECT on sessions/batches/events. This works because the API uses ON CONFLICT DO NOTHING without naming
-- columns and never uses RETURNING; both of those would need SELECT. It learns "new or duplicate" from the row count.
GRANT USAGE ON SCHEMA agentdet TO agentdet_ingest, agentdet_admin;
GRANT SELECT ON agentdet.sites TO agentdet_ingest;
GRANT INSERT ON agentdet.sessions, agentdet.batches, agentdet.events TO agentdet_ingest;
GRANT EXECUTE ON FUNCTION agentdet.claim_run(integer, uuid, bytea) TO agentdet_ingest;

GRANT SELECT, INSERT, UPDATE ON agentdet.sites TO agentdet_admin;
GRANT SELECT, INSERT, UPDATE, DELETE ON agentdet.runs, agentdet.session_runs TO agentdet_admin;
GRANT SELECT, DELETE ON agentdet.sessions, agentdet.batches, agentdet.events TO agentdet_admin;
GRANT SELECT ON agentdet.window_event_counts TO agentdet_admin;

-- The same rules again as row policies. They start to count when 0005 turns row security on.
CREATE POLICY ingest_reads  ON agentdet.sites    FOR SELECT TO agentdet_ingest USING (true);
CREATE POLICY ingest_writes ON agentdet.sessions FOR INSERT TO agentdet_ingest WITH CHECK (true);
CREATE POLICY ingest_writes ON agentdet.batches  FOR INSERT TO agentdet_ingest WITH CHECK (true);
CREATE POLICY ingest_writes ON agentdet.events   FOR INSERT TO agentdet_ingest WITH CHECK (true);
CREATE POLICY admin_all ON agentdet.sites        TO agentdet_admin USING (true) WITH CHECK (true);
CREATE POLICY admin_all ON agentdet.sessions     TO agentdet_admin USING (true) WITH CHECK (true);
CREATE POLICY admin_all ON agentdet.batches      TO agentdet_admin USING (true) WITH CHECK (true);
CREATE POLICY admin_all ON agentdet.events       TO agentdet_admin USING (true) WITH CHECK (true);
CREATE POLICY admin_all ON agentdet.runs         TO agentdet_admin USING (true) WITH CHECK (true);
CREATE POLICY admin_all ON agentdet.session_runs TO agentdet_admin USING (true) WITH CHECK (true);
