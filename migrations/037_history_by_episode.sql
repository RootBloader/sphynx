-- Continue Watching counts how often an episode was finished.
CREATE INDEX history_by_key ON watch_history(connection_id, profile_id, media_key);
