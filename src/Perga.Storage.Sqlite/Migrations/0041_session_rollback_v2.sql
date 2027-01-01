ALTER TABLE agent_sessions ADD COLUMN rollback_floor_turn_index INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agent_sessions ADD COLUMN rollback_starts_empty INTEGER NOT NULL DEFAULT 1;

UPDATE agent_sessions
SET rollback_floor_turn_index = COALESCE(
        (SELECT MAX(turn_index) FROM session_turns WHERE session_turns.session_id = agent_sessions.id),
        0
    ),
    rollback_starts_empty = CASE
        WHEN native_thread_id IS NULL THEN 1
        ELSE 0
    END;

UPDATE session_turns SET fork_anchor = NULL WHERE fork_anchor IS NOT NULL;
UPDATE session_turns SET superseded_by_epoch = NULL WHERE superseded_by_epoch IS NOT NULL;
