-- How a profile arranged Home. `shelves` has all it chose from, in order, including the ones it turned off.
-- Without them Home has the standard ones. `hide_watched` is null until a device saves it.
CREATE TABLE home_shelves (
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL,
  shelves TEXT CHECK (json_valid(shelves)),
  hide_watched INTEGER CHECK (hide_watched IN (0, 1)),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (connection_id, profile_id)
) WITHOUT ROWID;
