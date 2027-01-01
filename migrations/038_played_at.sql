-- When an episode was last played. Marking it played or unplayed leaves this alone.
ALTER TABLE playback_progress ADD COLUMN played_at INTEGER;
UPDATE playback_progress SET played_at=watched_at WHERE position_seconds>=10;
