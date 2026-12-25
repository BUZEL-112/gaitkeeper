-- Raw event counts per session, window length (5, 15 or 30 s), window and event type.
-- 15 s and 30 s windows are the 5 s blocks added together. A window with no events of a type has no row.
-- security_invoker: the reader needs rights on the tables themselves.
CREATE VIEW agentdet.window_event_counts WITH (security_invoker = true) AS
SELECT s.site_id, e.session_id, w.window_seconds, e.window_5s / (w.window_seconds / 5) AS window_index, e.kind, count(*) AS event_count
FROM agentdet.events e
JOIN agentdet.sessions s ON s.id = e.session_id
CROSS JOIN (VALUES (5), (15), (30)) AS w (window_seconds)
GROUP BY s.site_id, e.session_id, w.window_seconds, e.window_5s / (w.window_seconds / 5), e.kind;
