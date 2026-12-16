DROP TRIGGER IF EXISTS `sessions_purge_deleted_history`;--> statement-breakpoint
CREATE TRIGGER sessions_purge_deleted_history
AFTER UPDATE OF status ON sessions WHEN NEW.status = 'deleted'
BEGIN
  INSERT INTO deleted_chat_vector_rows (rowid)
    SELECT j.rowid FROM messages m JOIN embedding_jobs j ON j.source_id = m.id
    WHERE m.session_id = NEW.id AND j.source = 'chat';
  DELETE FROM embedding_jobs WHERE source = 'chat' AND source_id IN (
    SELECT id FROM messages WHERE session_id = NEW.id
  );
  DELETE FROM auto_review_projections WHERE session_id = NEW.id OR lead_id = NEW.id;
  DELETE FROM mcp_app_view_states WHERE session_id = NEW.id;
  DELETE FROM messages WHERE session_id = NEW.id;
  DELETE FROM subagent_runs WHERE session_id = NEW.id;
  DELETE FROM session_goals WHERE session_id = NEW.id;
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
    WHERE target_session_id = NEW.id AND phase = 'claimed';
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
    WHERE (source GLOB 'im:*' OR source GLOB 'imessage:*' OR source GLOB 'slack:*' OR source GLOB 'hook:*') AND phase = 'pending' AND CASE
      WHEN json_valid(payload) THEN CASE
        WHEN json_valid(json_extract(payload, '$[0].value')) THEN COALESCE(json_extract(json_extract(payload, '$[0].value'), CASE WHEN source GLOB 'slack:*' OR source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END) = NEW.id, 0)
        ELSE 0 END
      ELSE 0 END;
  DELETE FROM agent_input_queue_snapshots WHERE session_id = NEW.id;
  UPDATE sessions SET title = '', summary = NULL, list_preview = NULL, list_preview_role = NULL,
    list_message_count = 0, codex_plan_json = NULL, sdk_session_id = NULL WHERE id = NEW.id;
END;;--> statement-breakpoint
DROP TRIGGER IF EXISTS task_inbox_wait_clear;--> statement-breakpoint
CREATE TRIGGER task_inbox_wait_clear AFTER UPDATE OF cleared_at ON sessions
WHEN OLD.cleared_at IS NOT NEW.cleared_at
BEGIN
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
    WHERE phase = 'claimed' AND target_session_id = NEW.id AND (source GLOB 'im:*' OR source GLOB 'imessage:*' OR source GLOB 'slack:*' OR source GLOB 'hook:*');
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
    WHERE phase = 'pending' AND (source GLOB 'im:*' OR source GLOB 'imessage:*' OR source GLOB 'slack:*' OR source GLOB 'hook:*') AND CASE
      WHEN json_valid(payload) THEN CASE
        WHEN json_valid(json_extract(payload, '$[0].value')) THEN COALESCE(json_extract(json_extract(payload, '$[0].value'), CASE WHEN source GLOB 'slack:*' OR source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END) = NEW.id, 0)
        ELSE 0 END
      ELSE 0 END;
  UPDATE task_inbox_waits SET state = 'cancelled', matched_event_id = NULL
  WHERE session_id = NEW.id;
  DELETE FROM task_inbox_observations WHERE session_id = NEW.id;
END;;
