CREATE TRIGGER task_inbox_pending_on_soft_delete AFTER UPDATE OF status ON sessions
WHEN NEW.status = 'deleted'
BEGIN
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
    WHERE (source GLOB 'im:*' OR source GLOB 'imessage:*' OR source GLOB 'slack:*' OR source GLOB 'hook:*') AND phase = 'pending' AND CASE
      WHEN json_valid(payload) THEN CASE
        WHEN json_valid(json_extract(payload, '$[0].value')) THEN COALESCE(json_extract(json_extract(payload, '$[0].value'), CASE WHEN source GLOB 'slack:*' OR source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END) = NEW.id, 0)
        ELSE 0 END
      ELSE 0 END;
END;
--> statement-breakpoint
CREATE TRIGGER task_inbox_purge_pending_on_session_delete BEFORE DELETE ON sessions
BEGIN
  INSERT OR IGNORE INTO agent_input_queue_snapshots(source, message_id, authority, phase, payload, updated_at)
    VALUES ('task-inbox:deleted', OLD.id, OLD.id, 'settled', '[]', 0);
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
    WHERE target_session_id = OLD.id AND phase = 'claimed';
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
    WHERE (source GLOB 'im:*' OR source GLOB 'imessage:*' OR source GLOB 'slack:*' OR source GLOB 'hook:*') AND phase = 'pending' AND CASE
      WHEN json_valid(payload) THEN CASE
        WHEN json_valid(json_extract(payload, '$[0].value')) THEN COALESCE(json_extract(json_extract(payload, '$[0].value'), CASE WHEN source GLOB 'slack:*' OR source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END) = OLD.id, 0)
        ELSE 0 END
      ELSE 0 END;
END;
--> statement-breakpoint
CREATE TRIGGER task_inbox_pending_target_insert AFTER INSERT ON agent_input_queue_snapshots
WHEN (NEW.source GLOB 'im:*' OR NEW.source GLOB 'imessage:*' OR NEW.source GLOB 'slack:*' OR NEW.source GLOB 'hook:*') AND NEW.phase = 'pending' AND CASE
  WHEN json_valid(NEW.payload) THEN CASE
    WHEN json_valid(json_extract(NEW.payload, '$[0].value')) THEN
      json_type(json_extract(NEW.payload, '$[0].value'), CASE WHEN NEW.source GLOB 'slack:*' OR NEW.source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END) = 'text'
      AND (
        EXISTS (SELECT 1 FROM sessions WHERE id = json_extract(json_extract(NEW.payload, '$[0].value'), CASE WHEN NEW.source GLOB 'slack:*' OR NEW.source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END) AND status = 'deleted')
        OR EXISTS (SELECT 1 FROM agent_input_queue_snapshots WHERE source = 'task-inbox:deleted' AND message_id = json_extract(json_extract(NEW.payload, '$[0].value'), CASE WHEN NEW.source GLOB 'slack:*' OR NEW.source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END))
        OR (NEW.source GLOB 'im:*' AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = json_extract(json_extract(NEW.payload, '$[0].value'), '$.sessionId') AND status IS NOT 'deleted'))
      )
    ELSE 0 END
  ELSE 0 END
BEGIN
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]' WHERE rowid = NEW.rowid;
END;
--> statement-breakpoint
CREATE TRIGGER task_inbox_pending_target_update AFTER UPDATE OF payload, phase ON agent_input_queue_snapshots
WHEN (NEW.source GLOB 'im:*' OR NEW.source GLOB 'imessage:*' OR NEW.source GLOB 'slack:*' OR NEW.source GLOB 'hook:*') AND NEW.phase = 'pending' AND CASE
  WHEN json_valid(NEW.payload) THEN CASE
    WHEN json_valid(json_extract(NEW.payload, '$[0].value')) THEN
      json_type(json_extract(NEW.payload, '$[0].value'), CASE WHEN NEW.source GLOB 'slack:*' OR NEW.source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END) = 'text'
      AND (
        EXISTS (SELECT 1 FROM sessions WHERE id = json_extract(json_extract(NEW.payload, '$[0].value'), CASE WHEN NEW.source GLOB 'slack:*' OR NEW.source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END) AND status = 'deleted')
        OR EXISTS (SELECT 1 FROM agent_input_queue_snapshots WHERE source = 'task-inbox:deleted' AND message_id = json_extract(json_extract(NEW.payload, '$[0].value'), CASE WHEN NEW.source GLOB 'slack:*' OR NEW.source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END))
        OR (NEW.source GLOB 'im:*' AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = json_extract(json_extract(NEW.payload, '$[0].value'), '$.sessionId') AND status IS NOT 'deleted'))
      )
    ELSE 0 END
  ELSE 0 END
BEGIN
  UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]' WHERE rowid = NEW.rowid;
END;
--> statement-breakpoint
CREATE TRIGGER task_inbox_purge_pending_on_clear AFTER UPDATE OF cleared_at ON sessions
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
END;
--> statement-breakpoint
UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
WHERE (source GLOB 'im:*' OR source GLOB 'imessage:*' OR source GLOB 'slack:*' OR source GLOB 'hook:*') AND phase = 'pending' AND CASE
  WHEN json_valid(payload) THEN CASE
    WHEN json_valid(json_extract(payload, '$[0].value')) THEN
      json_type(json_extract(payload, '$[0].value'), CASE WHEN source GLOB 'slack:*' OR source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END) = 'text'
      AND (
        EXISTS (SELECT 1 FROM sessions WHERE id = json_extract(json_extract(agent_input_queue_snapshots.payload, '$[0].value'), CASE WHEN agent_input_queue_snapshots.source GLOB 'slack:*' OR agent_input_queue_snapshots.source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END) AND status = 'deleted')
        OR EXISTS (SELECT 1 FROM agent_input_queue_snapshots AS tombstone WHERE tombstone.source = 'task-inbox:deleted' AND tombstone.message_id = json_extract(json_extract(agent_input_queue_snapshots.payload, '$[0].value'), CASE WHEN agent_input_queue_snapshots.source GLOB 'slack:*' OR agent_input_queue_snapshots.source GLOB 'hook:*' THEN '$.target.sessionId' ELSE '$.sessionId' END))
        OR (source GLOB 'im:*' AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = json_extract(json_extract(agent_input_queue_snapshots.payload, '$[0].value'), '$.sessionId') AND status IS NOT 'deleted'))
      )
    ELSE 0 END
  ELSE 0 END;
