ALTER TABLE track_mounts
ADD COLUMN source TEXT NOT NULL DEFAULT 'data'
    CHECK (source IN ('data', 'val'));
