CREATE TABLE track_mounts (
    track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    source_track_id TEXT NOT NULL,
    source_path TEXT,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (track_id, name)
);
