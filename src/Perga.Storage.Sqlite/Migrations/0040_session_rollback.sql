ALTER TABLE session_turns ADD COLUMN fork_anchor TEXT;
ALTER TABLE session_turns ADD COLUMN superseded_by_epoch INTEGER;
