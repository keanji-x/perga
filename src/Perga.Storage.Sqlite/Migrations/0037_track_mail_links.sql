CREATE TABLE track_mail_links (
    id               TEXT PRIMARY KEY NOT NULL,
    track_id         TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    label            TEXT NOT NULL DEFAULT '',
    token_hash       TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
    token_prefix     TEXT NOT NULL,
    created_at_ms    INTEGER NOT NULL,
    last_used_at_ms  INTEGER,
    revoked_at_ms    INTEGER
);
CREATE INDEX idx_track_mail_links_track ON track_mail_links(track_id, created_at_ms DESC);

ALTER TABLE mails ADD COLUMN mail_link_id TEXT REFERENCES track_mail_links(id) ON DELETE CASCADE;
ALTER TABLE mails ADD COLUMN direction TEXT NOT NULL DEFAULT 'internal'
    CHECK (direction IN ('internal', 'external_in', 'external_out'));
ALTER TABLE mails ADD COLUMN sender_label TEXT;

CREATE INDEX idx_mails_mail_link ON mails(mail_link_id, created_at_ms ASC, id ASC)
    WHERE mail_link_id IS NOT NULL;
