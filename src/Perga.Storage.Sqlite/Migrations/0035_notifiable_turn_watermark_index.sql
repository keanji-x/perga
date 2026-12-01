CREATE INDEX IF NOT EXISTS idx_turns_session_notifiable_completed
    ON session_turns(session_id, completed_at_ms DESC, status)
    WHERE LOWER(status) IN ('completed', 'failed') AND completed_at_ms IS NOT NULL;
