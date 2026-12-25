-- Lets the API attach a session to a test run without being able to read runs.
-- Returns nothing in every case, so neither the API nor the browser learns whether the code was valid or what it means.
CREATE FUNCTION agentdet.claim_run(p_site integer, p_session uuid, p_code_hash bytea) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_run integer;
BEGIN
  SELECT id INTO v_run FROM agentdet.runs WHERE site_id = p_site AND code_hash = p_code_hash AND expires_at > now();
  IF v_run IS NULL THEN RETURN; END IF;
  INSERT INTO agentdet.sessions (id, site_id) VALUES (p_session, p_site) ON CONFLICT DO NOTHING;
  -- A session id that belongs to another site must not be labelled.
  IF NOT EXISTS (SELECT FROM agentdet.sessions WHERE id = p_session AND site_id = p_site) THEN RETURN; END IF;
  -- First session wins; a second session with the same code, or a second code for this session, is ignored.
  INSERT INTO agentdet.session_runs (session_id, run_id) VALUES (p_session, v_run) ON CONFLICT DO NOTHING;
END $$;
