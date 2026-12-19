CREATE TABLE IF NOT EXISTS metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE resources (
 collection TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL,
 deleted INTEGER NOT NULL DEFAULT 0, body TEXT NOT NULL CHECK(json_valid(body)),
 PRIMARY KEY(collection, id)
) STRICT;
CREATE TABLE runs (
 id TEXT PRIMARY KEY, version INTEGER NOT NULL, seq INTEGER NOT NULL, status TEXT NOT NULL,
 summary TEXT NOT NULL CHECK(json_valid(summary)), snapshot TEXT NOT NULL CHECK(json_valid(snapshot))
) STRICT;
CREATE TABLE events (
 run TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, seq INTEGER NOT NULL,
 type TEXT NOT NULL, time TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)),
 PRIMARY KEY(run,seq)
) STRICT;
CREATE TABLE ready (
 run TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, position TEXT NOT NULL,
 version INTEGER NOT NULL, PRIMARY KEY(run,position)
) STRICT;
CREATE TABLE links (
 category TEXT NOT NULL, id TEXT NOT NULL, run TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
 PRIMARY KEY(category,id)
) STRICT;
CREATE INDEX by_run ON links(run);
CREATE TABLE receipts (
 subject TEXT NOT NULL, command TEXT NOT NULL, target TEXT NOT NULL, key TEXT NOT NULL,
 digest TEXT NOT NULL, reply TEXT, owner TEXT, PRIMARY KEY(subject,command,target,key)
) STRICT;
CREATE INDEX by_owner ON receipts(owner);
PRAGMA user_version = 2;
