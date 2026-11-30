CREATE TABLE hourly_quota (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  bucket INTEGER NOT NULL,
  submissions INTEGER NOT NULL CHECK (submissions >= 0)
);
