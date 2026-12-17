CREATE TABLE IF NOT EXISTS desktop_feeds (
  channel TEXT NOT NULL CHECK (channel IN ('stable', 'beta', 'nightly')),
  platform TEXT NOT NULL CHECK (platform IN ('mac', 'linux', 'linux-arm64', 'win')),
  version TEXT NOT NULL,
  minimum_version TEXT NOT NULL,
  starts_at_ms INTEGER NOT NULL CHECK (starts_at_ms >= 0),
  rollout_percent INTEGER NOT NULL CHECK (rollout_percent BETWEEN 0 AND 100),
  metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object' AND json_extract(metadata_json, '$.version') IS version AND json_array_length(metadata_json, '$.files') > 0),
  PRIMARY KEY (channel, platform)
) STRICT;
