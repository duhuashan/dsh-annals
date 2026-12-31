CREATE TABLE IF NOT EXISTS pings (
  install_id TEXT NOT NULL,
  day TEXT NOT NULL,
  event TEXT NOT NULL,
  plugin_version TEXT NOT NULL,
  host_version TEXT NOT NULL,
  os TEXT NOT NULL,
  first_seen TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (install_id, day, event)
);
