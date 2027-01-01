-- Whether an episode was played again after it was finished. Marking it as unplayed clears this.
ALTER TABLE playback_progress ADD COLUMN rewatch INTEGER NOT NULL DEFAULT 0;
UPDATE playback_progress AS p SET rewatch=1
  FROM (SELECT connection_id,profile_id,media_key,count(*) AS finishes FROM watch_history
        WHERE completed=1 GROUP BY connection_id,profile_id,media_key) h
  WHERE h.connection_id=p.connection_id AND h.profile_id=p.profile_id AND h.media_key=p.media_key
    AND p.position_seconds>=10 AND h.finishes>p.completed;
