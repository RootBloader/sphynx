-- When an episode was last played. Marking it as played leaves this alone, and as unplayed clears it.
ALTER TABLE playback_progress ADD COLUMN played_at INTEGER;
UPDATE playback_progress SET played_at=watched_at WHERE position_seconds>=10;
