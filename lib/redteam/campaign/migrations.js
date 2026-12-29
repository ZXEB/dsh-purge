/**
 * Incremental migrations for Runtime v2 `runtime.db` (v2 adds max_output_bytes,
 * idempotency_claim, and durable outbox).
 */
export const RUNTIME_SCHEMA_VERSION = 2

export const RUNTIME_ENGAGEMENT_DDL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS campaign (
  id TEXT PRIMARY KEY,
  engagement_id TEXT NOT NULL,
  name TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'fixture',
  status TEXT NOT NULL DEFAULT 'draft',
  plan_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS task (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
  task_key TEXT NOT NULL,
  role TEXT NOT NULL,
  capability TEXT NOT NULL,
  adapter TEXT,
  lane TEXT NOT NULL DEFAULT 'fixture',
  join_policy TEXT NOT NULL DEFAULT 'all',
  status TEXT NOT NULL DEFAULT 'draft',
  input_json TEXT NOT NULL DEFAULT '{}',
  success_criteria_json TEXT NOT NULL DEFAULT '{}',
  evidence_requirements_json TEXT NOT NULL DEFAULT '[]',
  timeout_ms INTEGER NOT NULL DEFAULT 60000,
  max_output_bytes INTEGER NOT NULL DEFAULT 1048576,
  retry_limit INTEGER NOT NULL DEFAULT 1,
  attempts INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT,
  last_run_id TEXT,
  last_error_json TEXT,
  result_summary_json TEXT,
  next_on_success TEXT,
  next_on_failure TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(campaign_id, task_key)
);

CREATE TABLE IF NOT EXISTS task_dependency (
  campaign_id TEXT NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  depends_on_task_id TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  condition TEXT NOT NULL DEFAULT 'succeeded',
  PRIMARY KEY (task_id, depends_on_task_id)
);

CREATE TABLE IF NOT EXISTS run (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  engagement_id TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  adapter TEXT NOT NULL,
  adapter_version TEXT NOT NULL,
  lane TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  reused_from_run_id TEXT,
  command_display TEXT,
  exit_code INTEGER,
  stdout_ref TEXT,
  stderr_ref TEXT,
  observations_json TEXT NOT NULL DEFAULT '[]',
  metrics_json TEXT NOT NULL DEFAULT '{}',
  error_json TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS idempotency_claim (
  engagement_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'claimed',
  run_id TEXT,
  task_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (engagement_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id TEXT NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lease (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  run_id TEXT,
  owner TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  ttl_ms INTEGER NOT NULL DEFAULT 30000,
  acquired_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  released_at TEXT
);

CREATE TABLE IF NOT EXISTS event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id TEXT,
  task_id TEXT,
  run_id TEXT,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS artifact (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  mime TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS adapter_health (
  adapter_id TEXT PRIMARY KEY,
  version TEXT,
  ok INTEGER NOT NULL DEFAULT 0,
  lanes_json TEXT NOT NULL DEFAULT '[]',
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  detail_json TEXT NOT NULL DEFAULT '{}',
  checked_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS session_binding (
  root_session_id TEXT PRIMARY KEY,
  engagement_id TEXT NOT NULL,
  bound_by_session_id TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_rt_task_campaign_status ON task(campaign_id, status);
CREATE INDEX IF NOT EXISTS ix_rt_run_idem ON run(engagement_id, idempotency_key, status);
CREATE INDEX IF NOT EXISTS ix_rt_run_task ON run(task_id);
CREATE INDEX IF NOT EXISTS ix_rt_lease_status ON lease(status, expires_at);
CREATE INDEX IF NOT EXISTS ix_rt_event_campaign ON event(campaign_id, id);
CREATE INDEX IF NOT EXISTS ix_rt_artifact_run ON artifact(run_id);
CREATE INDEX IF NOT EXISTS ix_rt_outbox_status ON outbox(status, id);
`

export const RUNTIME_GLOBAL_DDL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS session_binding (
  root_session_id TEXT PRIMARY KEY,
  engagement_id TEXT NOT NULL,
  bound_by_session_id TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS adapter_health (
  adapter_id TEXT PRIMARY KEY,
  version TEXT,
  ok INTEGER NOT NULL DEFAULT 0,
  lanes_json TEXT NOT NULL DEFAULT '[]',
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  detail_json TEXT NOT NULL DEFAULT '{}',
  checked_at TEXT NOT NULL
);
`

function hasColumn(db, table, col) {
  const cols = db.prepare(`PRAGMA table_info("${table}")`).all()
  return cols.some((c) => c.name === col)
}

export function migrateRuntimeDb(db) {
  db.exec(RUNTIME_ENGAGEMENT_DDL)
  if (!hasColumn(db, 'task', 'max_output_bytes')) {
    db.exec('ALTER TABLE task ADD COLUMN max_output_bytes INTEGER NOT NULL DEFAULT 1048576')
  }
  const uv = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
  if (uv < RUNTIME_SCHEMA_VERSION) {
    db.exec(`PRAGMA user_version = ${RUNTIME_SCHEMA_VERSION}`)
  }
  return RUNTIME_SCHEMA_VERSION
}

export function migrateGlobalRuntimeDb(db) {
  db.exec(RUNTIME_GLOBAL_DDL)
  const uv = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
  if (uv < RUNTIME_SCHEMA_VERSION) {
    db.exec(`PRAGMA user_version = ${RUNTIME_SCHEMA_VERSION}`)
  }
  return RUNTIME_SCHEMA_VERSION
}
