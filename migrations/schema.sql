-- The complete schema at version 36. Every database starts here. Later changes go in new numbered
-- files only, which run once on each database.

CREATE TABLE device_sessions (
  id INTEGER PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  device_name TEXT,
  platform TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  revoked_at INTEGER,
  profile_id TEXT NOT NULL DEFAULT 'default'
);
CREATE INDEX device_sessions_connection ON device_sessions (connection_id);

CREATE TABLE job_state (
  name TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'running', 'failed')),
  last_started_at INTEGER,
  last_finished_at INTEGER,
  last_success_at INTEGER,
  last_error TEXT,
  last_duration_ms INTEGER,
  run_count INTEGER NOT NULL DEFAULT 0,
  failure_count INTEGER NOT NULL DEFAULT 0,
  next_run_at INTEGER,
  locked_until INTEGER
);

CREATE TABLE titles (
  id INTEGER PRIMARY KEY,
  media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv')),
  tmdb_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  original_title TEXT,
  overview TEXT,
  release_date TEXT,
  year INTEGER,
  runtime_minutes INTEGER,
  status TEXT,
  popularity REAL,
  vote_average REAL,
  vote_count INTEGER,
  content_rating TEXT,
  genres_json TEXT,
  poster_path TEXT,
  backdrop_path TEXT,
  logo_path TEXT,
  in_discovery_pool INTEGER NOT NULL DEFAULT 0,
  metadata_fetched_at INTEGER,
  metadata_expires_at INTEGER,
  detail_at INTEGER,
  cast_json TEXT,
  trailer_key TEXT,
  trending_rank INTEGER,
  crew_json TEXT,
  release_windows TEXT,
  UNIQUE (media_type, tmdb_id)
);
CREATE INDEX titles_pool ON titles (in_discovery_pool, media_type, popularity DESC);
CREATE INDEX titles_title ON titles (title COLLATE NOCASE);

CREATE TABLE title_external_ids (
  title_id INTEGER NOT NULL REFERENCES titles(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (title_id, source)
);
CREATE INDEX title_external_ids_lookup ON title_external_ids (source, value);

CREATE TABLE title_aliases (
  title_id INTEGER NOT NULL REFERENCES titles(id) ON DELETE CASCADE,
  normalized TEXT NOT NULL,
  display TEXT NOT NULL,
  country TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK (kind IN ('primary', 'original', 'alternative')),
  PRIMARY KEY (title_id, normalized, country)
);
CREATE INDEX title_aliases_normalized ON title_aliases (normalized);

CREATE TABLE seasons (
  id INTEGER PRIMARY KEY,
  title_id INTEGER NOT NULL REFERENCES titles(id) ON DELETE CASCADE,
  season_number INTEGER NOT NULL,
  name TEXT,
  overview TEXT,
  air_date TEXT,
  episode_count INTEGER,
  poster_path TEXT,
  episodes_at INTEGER,
  UNIQUE (title_id, season_number)
);

CREATE TABLE episodes (
  id INTEGER PRIMARY KEY,
  title_id INTEGER NOT NULL REFERENCES titles(id) ON DELETE CASCADE,
  season_id INTEGER NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
  season_number INTEGER NOT NULL,
  episode_number INTEGER NOT NULL,
  tmdb_episode_id INTEGER,
  name TEXT,
  overview TEXT,
  air_date TEXT,
  runtime_minutes INTEGER,
  still_path TEXT,
  UNIQUE (title_id, season_number, episode_number)
);
CREATE INDEX episodes_air_date ON episodes (air_date);
CREATE INDEX episodes_title_air ON episodes(title_id,air_date);

CREATE TABLE watch_history (
  id INTEGER PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  media_key TEXT NOT NULL,
  title_id INTEGER REFERENCES titles(id) ON DELETE SET NULL,
  watched_at INTEGER NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0,
  profile_id TEXT NOT NULL DEFAULT 'default'
);
CREATE INDEX watch_history_recent ON watch_history (connection_id, watched_at DESC);
CREATE INDEX profile_history ON watch_history(connection_id, profile_id, watched_at DESC);

CREATE TABLE discovery_results (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  media_key TEXT NOT NULL,
  provider TEXT NOT NULL,
  revision TEXT NOT NULL,
  checked_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  candidates TEXT NOT NULL CHECK(json_valid(candidates)),
  PRIMARY KEY(connection_id, media_key, provider)
);
CREATE INDEX discovery_expiry ON discovery_results(expires_at);

CREATE TABLE published_titles (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  title_id INTEGER NOT NULL REFERENCES titles(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  visible INTEGER NOT NULL,
  metadata_at INTEGER,
  discovery_key TEXT,
  discovery_until INTEGER,
  first_available_at INTEGER,
  PRIMARY KEY(connection_id,title_id)
);
CREATE INDEX published_revision ON published_titles(connection_id,revision);

CREATE TABLE play_checks (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  title_id INTEGER NOT NULL REFERENCES titles(id) ON DELETE CASCADE,
  play_key TEXT NOT NULL,
  checked_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  PRIMARY KEY(connection_id,play_key)
);
CREATE INDEX checks_title ON play_checks(connection_id,title_id,state);
CREATE INDEX play_checks_access ON play_checks(connection_id,state,expires_at);

CREATE TABLE verified_files (
  connection_id TEXT NOT NULL,
  play_key TEXT NOT NULL,
  file_id INTEGER NOT NULL REFERENCES library_files(id) ON DELETE CASCADE,
  release_id TEXT NOT NULL,
  path TEXT NOT NULL,
  PRIMARY KEY(connection_id,play_key,file_id),
  FOREIGN KEY(connection_id,play_key) REFERENCES play_checks(connection_id,play_key) ON DELETE CASCADE
);
-- Cascading file deletes and the check for a file mapped to two episodes both search by file_id.
CREATE INDEX verified_files_file ON verified_files(file_id);

CREATE TABLE application_settings (
  id INTEGER PRIMARY KEY CHECK (id=1),
  ciphertext TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE provider_metrics (
 id TEXT PRIMARY KEY,
 last_run INTEGER, last_success INTEGER, latency INTEGER,
 discovered INTEGER NOT NULL DEFAULT 0, matched INTEGER NOT NULL DEFAULT 0,
 errors INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE activity (
 id INTEGER PRIMARY KEY, time INTEGER NOT NULL, kind TEXT NOT NULL,
 message TEXT NOT NULL, status TEXT NOT NULL
);

CREATE TABLE library_metadata (
 file_id INTEGER PRIMARY KEY REFERENCES library_files(id) ON DELETE CASCADE,
 title_id INTEGER REFERENCES titles(id) ON DELETE CASCADE,
 play_key TEXT,
 outcome TEXT NOT NULL CHECK(outcome IN ('matched','unmatched','retry')),
 next_at INTEGER NOT NULL,
 retry_step INTEGER NOT NULL DEFAULT 0
  CHECK (retry_step BETWEEN 0 AND 3));
CREATE INDEX library_metadata_due ON library_metadata(next_at);
CREATE INDEX library_metadata_key ON library_metadata(play_key);
CREATE INDEX library_metadata_title ON library_metadata(title_id);
-- Only manual work and outstanding retries need to be found in deadline order.
CREATE INDEX library_metadata_pending ON library_metadata(next_at)
 WHERE next_at=0 OR (retry_step>0 AND next_at>0);

CREATE TABLE pool_visits (
 connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
 title_id INTEGER NOT NULL REFERENCES titles(id) ON DELETE CASCADE,
 next_at INTEGER NOT NULL,
 PRIMARY KEY(connection_id,title_id)
);

CREATE TABLE connections (
  id TEXT PRIMARY KEY,
  credential_status TEXT NOT NULL DEFAULT 'valid'
    CHECK (credential_status IN ('valid', 'invalid', 'removed')),
  library_synced_at INTEGER,
  library_sync_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  catalog_checked_at INTEGER
);

CREATE TABLE genre_names (genre_id INTEGER PRIMARY KEY, name TEXT NOT NULL);

CREATE TABLE watchlist (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  title_id INTEGER NOT NULL REFERENCES titles(id) ON DELETE CASCADE,
  added_at INTEGER NOT NULL,
  profile_id TEXT NOT NULL DEFAULT 'default',
  PRIMARY KEY (connection_id, profile_id, title_id)
);
CREATE INDEX watchlist_by_title ON watchlist(connection_id,title_id);

CREATE TABLE playback_progress (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  media_key TEXT NOT NULL,
  position_seconds REAL NOT NULL,
  duration_seconds REAL,
  completed INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  watched_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  profile_id TEXT NOT NULL DEFAULT 'default',
  finish_due_at INTEGER,
  through_episode INTEGER,
  PRIMARY KEY (connection_id, profile_id, media_key)
);
CREATE INDEX playback_progress_updated ON playback_progress (connection_id, profile_id, updated_at);
CREATE INDEX progress_due ON playback_progress(finish_due_at) WHERE finish_due_at IS NOT NULL;

CREATE TABLE discovery_packs (
  connection_id TEXT NOT NULL,
  media_key TEXT NOT NULL,
  provider TEXT NOT NULL,
  release_id TEXT NOT NULL,
  PRIMARY KEY(connection_id, media_key, provider, release_id),
  FOREIGN KEY(connection_id, media_key, provider)
    REFERENCES discovery_results(connection_id, media_key, provider) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX pack_hash_cleanup ON discovery_packs(release_id);

CREATE TABLE discovery_evidence (
  connection_id TEXT NOT NULL,
  media_key TEXT NOT NULL,
  provider TEXT NOT NULL,
  release_id TEXT NOT NULL,
  uhd_name TEXT,
  available_until INTEGER,
  PRIMARY KEY(connection_id,media_key,provider,release_id),
  FOREIGN KEY(connection_id,media_key,provider)
    REFERENCES discovery_results(connection_id,media_key,provider) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX evidence_hash ON discovery_evidence(release_id);

CREATE TABLE discovery_misses (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  play_key TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  PRIMARY KEY(connection_id,play_key)
) WITHOUT ROWID;

CREATE TABLE episode_orders (
  title_id INTEGER PRIMARY KEY REFERENCES titles(id) ON DELETE CASCADE,
  episode_count INTEGER NOT NULL,
  lengths TEXT,
  expires_at INTEGER NOT NULL
);

CREATE TABLE notification_settings (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  min_height INTEGER NOT NULL DEFAULT 0,
  months INTEGER NOT NULL DEFAULT 6,
  PRIMARY KEY (connection_id, profile_id)
);

CREATE TABLE notification_devices (
  session_id INTEGER PRIMARY KEY REFERENCES device_sessions(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  ciphertext TEXT NOT NULL,
  zone TEXT NOT NULL,
  enrolled_at INTEGER NOT NULL,
  local INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE notification_watches (
  connection_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  title_id INTEGER NOT NULL,
  active_at INTEGER NOT NULL,
  next_scan INTEGER NOT NULL DEFAULT 0,
  found_height INTEGER NOT NULL DEFAULT -1,
  PRIMARY KEY (connection_id,profile_id,title_id),
  FOREIGN KEY (connection_id,profile_id,title_id)
    REFERENCES watchlist(connection_id,profile_id,title_id) ON DELETE CASCADE
);

CREATE TABLE notification_receipts (
  connection_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  title_id INTEGER NOT NULL,
  play_key TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  retry_at INTEGER,
  notified_height INTEGER NOT NULL DEFAULT -1,
  PRIMARY KEY (connection_id,profile_id,title_id,play_key,token_hash),
  FOREIGN KEY (connection_id,profile_id,title_id)
    REFERENCES watchlist(connection_id,profile_id,title_id) ON DELETE CASCADE
);

CREATE TABLE watchlist_bookmarks (
  connection_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  title_id INTEGER NOT NULL,
  PRIMARY KEY(connection_id,profile_id,title_id),
  FOREIGN KEY(connection_id,profile_id,title_id)
    REFERENCES watchlist(connection_id,profile_id,title_id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE notification_inbox (
  id TEXT PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES notification_devices(session_id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  title_id INTEGER NOT NULL,
  play_key TEXT NOT NULL,
  label TEXT NOT NULL,
  height INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY(connection_id,profile_id,title_id)
    REFERENCES watchlist(connection_id,profile_id,title_id) ON DELETE CASCADE
);
CREATE INDEX inbox_session ON notification_inbox(session_id,created_at);
CREATE INDEX inbox_expiry ON notification_inbox(created_at);

CREATE TABLE profile_photos (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL,
  jpeg BLOB NOT NULL CHECK(length(jpeg) <= 524288),
  PRIMARY KEY (connection_id, profile_id)
);

CREATE TABLE profile_resets (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  PRIMARY KEY (connection_id, profile_id)
) WITHOUT ROWID;

CREATE TABLE parser_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL
);

CREATE TABLE profile_changes (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (connection_id, profile_id)
) WITHOUT ROWID;

CREATE TABLE storage_instances (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 50),
  -- Turned off or missing code hides files without deleting them.
  active INTEGER NOT NULL DEFAULT 1,
  -- Listed in the background and matched to titles.
  indexed INTEGER NOT NULL DEFAULT 1,
  -- Its settings changed, so nothing stored is trusted until the next complete listing.
  relist INTEGER NOT NULL DEFAULT 0,
  listed_at INTEGER,
  -- Last attempt, whether or not it worked. Empty means as soon as possible.
  checked_at INTEGER,
  refresh_ms INTEGER NOT NULL DEFAULT 900000,
  -- The service's own change marker for the last complete listing, and when that was read in full.
  revision TEXT,
  full_at INTEGER,
  -- The marker was still the same at this time, so everything stored was still there.
  confirmed_at INTEGER,
  fresh_ms INTEGER GENERATED ALWAYS AS (max(3600000, CASE indexed WHEN 1 THEN 2*refresh_ms ELSE 0 END)) VIRTUAL,
  error TEXT,
  release_kind TEXT
);

CREATE TABLE server_account (
  id INTEGER PRIMARY KEY CHECK (id=1),
  connection_id TEXT NOT NULL REFERENCES connections(id)
);

CREATE TABLE library_items (
  id INTEGER PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL REFERENCES storage_instances(id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL CHECK (length(source_kind) BETWEEN 1 AND 64 AND source_kind GLOB '[a-z]*' AND source_kind NOT GLOB '*[^a-z0-9_-]*'),
  ref TEXT NOT NULL,
  release_id TEXT,
  name TEXT NOT NULL,
  size_bytes INTEGER,
  download_state TEXT,
  download_present INTEGER NOT NULL DEFAULT 0,
  provider_created_at TEXT,
  first_seen_at INTEGER NOT NULL,
  synced_at INTEGER NOT NULL,
  UNIQUE (connection_id, instance_id, source_kind, ref)
);
CREATE INDEX library_items_hash ON library_items (release_id);
CREATE INDEX library_items_instance ON library_items (instance_id);

CREATE TABLE library_files (
  id INTEGER PRIMARY KEY,
  library_item_id INTEGER NOT NULL REFERENCES library_items(id) ON DELETE CASCADE,
  ref TEXT NOT NULL,
  -- The number in public `file:hash:number` keys. Watch history stores these.
  provider_file_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  short_name TEXT NOT NULL,
  size_bytes INTEGER,
  mime_type TEXT,
  is_video INTEGER NOT NULL DEFAULT 0,
  UNIQUE (library_item_id, ref)
);

CREATE TABLE release_files (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  release_id TEXT NOT NULL,
  file_id INTEGER NOT NULL REFERENCES library_files(id) ON DELETE CASCADE,
  PRIMARY KEY (connection_id, release_id, file_id)
) WITHOUT ROWID;
CREATE INDEX release_files_file ON release_files(file_id);

CREATE TABLE acquisitions (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL,
  destination_id TEXT NOT NULL REFERENCES storage_instances(id) ON DELETE CASCADE,
  release_id TEXT NOT NULL,
  media_key TEXT NOT NULL,
  name TEXT,
  receipt TEXT NOT NULL CHECK (json_valid(receipt)),
  files TEXT CHECK (files IS NULL OR json_valid(files)),
  state TEXT NOT NULL CHECK (state IN ('pending','ready','failed')),
  started_at INTEGER NOT NULL,
  next_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  -- Set only for imports started in the dashboard. Playback has its own retry path.
  request_id TEXT,
  title TEXT,
  phase TEXT,
  progress REAL,
  PRIMARY KEY (connection_id, instance_id, release_id)
);
CREATE INDEX acquisitions_due ON acquisitions(next_at) WHERE state='pending';
CREATE UNIQUE INDEX acquisition_request ON acquisitions(request_id) WHERE request_id IS NOT NULL;
CREATE INDEX acquisition_recent ON acquisitions(connection_id,started_at DESC) WHERE request_id IS NOT NULL;

CREATE TABLE extension_state (
  instance_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL CHECK (json_valid(value)),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (instance_id, key)
) WITHOUT ROWID;

CREATE TABLE account_acquirers (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  acquirer TEXT NOT NULL,
  PRIMARY KEY (connection_id, acquirer)
) WITHOUT ROWID;

CREATE TABLE release_availability (
  release_id TEXT NOT NULL REFERENCES releases(release_id) ON DELETE CASCADE,
  acquirer TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('ready', 'unavailable', 'error')),
  checked_at INTEGER NOT NULL,
  last_success_at INTEGER,
  expires_at INTEGER NOT NULL,
  error TEXT,
  PRIMARY KEY (release_id, acquirer)
) WITHOUT ROWID;
CREATE INDEX release_availability_expiry ON release_availability (expires_at);
CREATE INDEX release_availability_acquirer ON release_availability (acquirer);

CREATE TABLE release_episode_files (
  release_id TEXT NOT NULL REFERENCES releases(release_id) ON DELETE CASCADE,
  season INTEGER NOT NULL,
  episode INTEGER NOT NULL,
  name TEXT NOT NULL,
  bytes INTEGER,
  PRIMARY KEY(release_id, season, episode, name)
) WITHOUT ROWID;

-- A release ID can include a provider namespace.
CREATE TABLE releases (
  release_id TEXT PRIMARY KEY CHECK (length(release_id) BETWEEN 1 AND 193),
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

CREATE VIEW discovery_watchlist AS
SELECT w.* FROM watchlist w
LEFT JOIN watchlist_bookmarks b USING(connection_id,profile_id,title_id)
WHERE b.title_id IS NULL;

CREATE VIEW pending_discovery AS
SELECT w.*, unixepoch(max(w.added_at,coalesce(a.active_at,0))/1000.0,'unixepoch',
  '+'||coalesce(s.months,6)||' months','floor','subsec')*1000 AS watch_until
FROM discovery_watchlist w
LEFT JOIN notification_watches a USING(connection_id,profile_id,title_id)
LEFT JOIN notification_settings s USING(connection_id,profile_id)
WHERE coalesce(a.found_height,-1)<coalesce(s.min_height,0);

CREATE VIEW mapped_files AS
 SELECT i.connection_id,m.title_id,m.play_key,max(i.synced_at,coalesce(s.confirmed_at,0))+s.fresh_ms AS expires_at,
        f.id AS file_id,f.short_name,f.size_bytes,i.release_id
 FROM library_metadata m JOIN library_files f ON f.id=m.file_id AND f.is_video=1
 JOIN library_items i ON i.id=f.library_item_id AND i.download_present=1
 JOIN storage_instances s ON s.id=i.instance_id AND s.active=1 AND s.relist=0
 JOIN connections c ON c.id=i.connection_id AND c.credential_status='valid'
 WHERE m.outcome='matched' AND m.play_key IS NOT NULL;

CREATE VIEW verified_checks AS
 SELECT p.connection_id,p.title_id,p.play_key,p.expires_at FROM play_checks p
 JOIN verified_files v USING(connection_id,play_key)
 JOIN library_files f ON f.id=v.file_id AND f.is_video=1 AND f.path=v.path
 JOIN library_items i ON i.id=f.library_item_id AND i.connection_id=p.connection_id AND i.download_present=1
  AND (i.release_id=v.release_id OR EXISTS (SELECT 1 FROM release_files r WHERE r.connection_id=i.connection_id AND r.release_id=v.release_id AND r.file_id=f.id))
 JOIN storage_instances s ON s.id=i.instance_id AND s.active=1 AND s.relist=0
 JOIN connections c ON c.id=p.connection_id AND c.credential_status='valid'
 WHERE p.state='ready';

CREATE VIEW candidate_evidence AS
SELECT r.connection_id,r.media_key,r.provider,json_extract(j.value,'$.releaseId') release_id,
       CASE WHEN json_extract(j.value,'$.height')=2160 THEN json_extract(j.value,'$.name') END uhd_name,
       (SELECT max(o.expires_at) FROM release_availability o JOIN account_acquirers a ON a.acquirer=o.acquirer
         WHERE o.release_id=json_extract(j.value,'$.releaseId') AND o.state='ready' AND a.connection_id=r.connection_id) available_until
FROM discovery_results r JOIN json_each(r.candidates) j
WHERE json_extract(j.value,'$.authorized')=1 AND json_extract(j.value,'$.confidence')>=0.9
  AND json_extract(j.value,'$.key')=r.media_key AND json_extract(j.value,'$.releaseId') IS NOT NULL;

-- SQLite can push file and release filters into both branches. Each is already unique, so only
-- exclude explicit links that repeat the library's own release.
CREATE VIEW file_releases AS
 SELECT f.id AS file_id, i.connection_id, i.release_id FROM library_items i JOIN library_files f ON f.library_item_id=i.id
 JOIN storage_instances s ON s.id=i.instance_id AND s.active=1 AND s.relist=0 WHERE i.source_kind=s.release_kind AND i.release_id IS NOT NULL
 UNION ALL
 SELECT r.file_id, r.connection_id, r.release_id FROM release_files r JOIN library_files f ON f.id=r.file_id
 JOIN library_items i ON i.id=f.library_item_id JOIN storage_instances s ON s.id=i.instance_id AND s.active=1 AND s.relist=0
 WHERE i.source_kind IS NOT s.release_kind OR i.connection_id<>r.connection_id OR i.release_id IS NOT r.release_id;

CREATE VIEW playable_checks AS
 SELECT connection_id,title_id,play_key,expires_at FROM verified_checks
 UNION SELECT connection_id,title_id,play_key,expires_at FROM mapped_files;

CREATE TRIGGER activity_limit AFTER INSERT ON activity BEGIN
 DELETE FROM activity WHERE id <= NEW.id - 500;
END;

CREATE TRIGGER discovery_forget AFTER UPDATE OF credential_status ON connections
WHEN NEW.credential_status = 'removed' BEGIN
  DELETE FROM discovery_results WHERE connection_id = NEW.id;
END;

CREATE TRIGGER discovery_synced AFTER UPDATE OF library_synced_at ON connections BEGIN
  DELETE FROM discovery_results WHERE connection_id = NEW.id AND provider = 'library';
END;

CREATE TRIGGER forget_misses AFTER DELETE ON play_checks
BEGIN
  DELETE FROM discovery_misses WHERE connection_id=OLD.connection_id AND play_key=OLD.play_key;
END;

CREATE TRIGGER invalidate_episode_order AFTER UPDATE OF tmdb_episode_id ON episodes
WHEN OLD.season_number=1 AND OLD.tmdb_episode_id IS NOT NEW.tmdb_episode_id
BEGIN
  DELETE FROM episode_orders WHERE title_id=OLD.title_id;
END;

CREATE TRIGGER remove_episode_order AFTER DELETE ON episodes WHEN OLD.season_number=1
BEGIN
  DELETE FROM episode_orders WHERE title_id=OLD.title_id;
END;

CREATE TRIGGER revoke_notifications AFTER UPDATE OF revoked_at ON device_sessions
WHEN NEW.revoked_at IS NOT NULL BEGIN
  DELETE FROM notification_devices WHERE session_id=NEW.id;
END;

CREATE TRIGGER library_item_changed AFTER UPDATE OF release_id,name ON library_items
WHEN OLD.release_id IS NOT NEW.release_id OR OLD.name IS NOT NEW.name
BEGIN
 DELETE FROM library_metadata WHERE file_id IN (SELECT id FROM library_files WHERE library_item_id=NEW.id);
 DELETE FROM verified_files WHERE file_id IN (SELECT id FROM library_files WHERE library_item_id=NEW.id);
 DELETE FROM release_files WHERE file_id IN (SELECT id FROM library_files WHERE library_item_id=NEW.id);
END;

CREATE TRIGGER library_file_changed AFTER UPDATE OF path,short_name,is_video ON library_files
WHEN OLD.path IS NOT NEW.path OR OLD.short_name IS NOT NEW.short_name OR OLD.is_video IS NOT NEW.is_video
BEGIN
 DELETE FROM library_metadata WHERE file_id=NEW.id;
 DELETE FROM verified_files WHERE file_id=NEW.id;
 DELETE FROM release_files WHERE file_id=NEW.id;
END;

CREATE TRIGGER library_file_resized AFTER UPDATE OF size_bytes ON library_files WHEN OLD.size_bytes IS NOT NEW.size_bytes
BEGIN
 DELETE FROM release_files WHERE file_id=NEW.id;
 -- Different contents can be a different video. Keep the match until it was checked again.
 UPDATE library_metadata SET next_at=0 WHERE file_id=NEW.id;
END;

CREATE TRIGGER evidence_hit AFTER INSERT ON release_availability
BEGIN
  UPDATE discovery_evidence SET available_until=(SELECT max(o.expires_at) FROM release_availability o
    JOIN account_acquirers a ON a.acquirer=o.acquirer AND a.connection_id=discovery_evidence.connection_id
    WHERE o.release_id=NEW.release_id AND o.state='ready') WHERE release_id=NEW.release_id;
END;

CREATE TRIGGER evidence_change AFTER UPDATE ON release_availability
BEGIN
  UPDATE discovery_evidence SET available_until=(SELECT max(o.expires_at) FROM release_availability o
    JOIN account_acquirers a ON a.acquirer=o.acquirer AND a.connection_id=discovery_evidence.connection_id
    WHERE o.release_id=NEW.release_id AND o.state='ready') WHERE release_id=NEW.release_id;
END;

CREATE TRIGGER evidence_remove AFTER DELETE ON release_availability
BEGIN
  UPDATE discovery_evidence SET available_until=(SELECT max(o.expires_at) FROM release_availability o
    JOIN account_acquirers a ON a.acquirer=o.acquirer AND a.connection_id=discovery_evidence.connection_id
    WHERE o.release_id=OLD.release_id AND o.state='ready') WHERE release_id=OLD.release_id;
  DELETE FROM release_episode_files WHERE release_id=OLD.release_id
    AND NOT EXISTS (SELECT 1 FROM release_availability WHERE release_id=OLD.release_id);
END;

CREATE TRIGGER acquirer_added AFTER INSERT ON account_acquirers
BEGIN
  UPDATE discovery_evidence SET available_until=(SELECT max(o.expires_at) FROM release_availability o
    JOIN account_acquirers a ON a.acquirer=o.acquirer AND a.connection_id=NEW.connection_id
    WHERE o.release_id=discovery_evidence.release_id AND o.state='ready') WHERE connection_id=NEW.connection_id;
END;

CREATE TRIGGER acquirer_removed AFTER DELETE ON account_acquirers
BEGIN
  UPDATE discovery_evidence SET available_until=(SELECT max(o.expires_at) FROM release_availability o
    JOIN account_acquirers a ON a.acquirer=o.acquirer AND a.connection_id=OLD.connection_id
    WHERE o.release_id=discovery_evidence.release_id AND o.state='ready') WHERE connection_id=OLD.connection_id;
END;

CREATE TRIGGER evidence_insert AFTER INSERT ON discovery_results WHEN NEW.candidates!='[]'
BEGIN
  INSERT OR IGNORE INTO discovery_evidence SELECT * FROM candidate_evidence
    WHERE connection_id=NEW.connection_id AND media_key=NEW.media_key AND provider=NEW.provider;
END;

CREATE TRIGGER evidence_update AFTER UPDATE OF candidates ON discovery_results WHEN NEW.candidates<>OLD.candidates
BEGIN
  DELETE FROM discovery_evidence WHERE connection_id=OLD.connection_id AND media_key=OLD.media_key AND provider=OLD.provider;
  INSERT OR IGNORE INTO discovery_evidence SELECT * FROM candidate_evidence
    WHERE connection_id=NEW.connection_id AND media_key=NEW.media_key AND provider=NEW.provider;
END;
