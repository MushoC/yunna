// SQLite schema & versioned migrations for Yunna host.db.
// Preserves legacy tables (tickets_view, deliveries, session_leases) for zero-downtime compatibility with existing host.db files.

// 内置采集器与旧版单行解析器写入不同的来源名，同一回复的分块使用同一组消息和请求 ID。
import { CLAUDE_USAGE_APPS } from '../contracts/subscription-quota.mjs'
export { CLAUDE_USAGE_APPS }
export const CLAUDE_USAGE_PREDICATE = `source_app IN ('${CLAUDE_USAGE_APPS.join("', '")}') AND kind = 'llm.call'
  AND billing_source IS NOT 'proxied_dedup' AND json_valid(attrs_json)`
export const CLAUDE_MESSAGE = "json_extract(attrs_json, '$.message_id')"
export const CLAUDE_REQUEST = "json_extract(attrs_json, '$.request_id')"

const LEGACY_CHAT_USAGE = `source_app = 'desk-chat' AND kind = 'chat.assistant'
  AND billing_source = 'subscription' AND duration_ms > 0`
// 用量投影补到了哪条事件。投影多出一张表（或口径变了）就换一个键名：老库打开时找不到新键，按全部历史事件重算一遍
const USAGE_SEQ_KEY = 'projected_seq_v4'

// Secondary indexes for core-emitted events by kind (shared by fresh schema and v1 -> v2 migration).
const DESK_CORE_INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_te_desk_kind_ts  ON trace_events(kind, ts_ms DESC) WHERE source_kind = 'desk_core';
CREATE INDEX IF NOT EXISTS idx_te_run ON trace_events(json_extract(attrs_json, '$.run_id'), kind, ts_ms DESC, seq DESC)
  WHERE source_kind = 'desk_core' AND json_valid(attrs_json);
CREATE INDEX IF NOT EXISTS idx_te_request ON trace_events(json_extract(attrs_json, '$.request_id'), kind, ts_ms DESC, seq DESC)
  WHERE source_kind = 'desk_core' AND json_valid(attrs_json);
`

// readTopicRelations() 三个查询缺失索引（span_id 关联 trace_links、session.topic.linked / session.created 按 kind 扫）。
// 单独成段以便新库 SCHEMA_SQL 与 v3 → v4 升级复用，避免全表扫描 trace_events。
const TOPIC_RELATION_INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_trace_events_span_id ON trace_events(span_id, session_id) WHERE span_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_te_topic_relation_kind ON trace_events(kind, ts_ms ASC, lamport_ts ASC, origin_host ASC, origin_seq ASC)
  WHERE kind = 'session.topic.linked' OR kind = 'session.created';
`

// 有用量却没记下花费的调用（入库时还不认得这个型号的单价）：花费留到读的时候按现价补
export const UNCOSTED_CALL = `model IS NOT NULL AND (cost_usd IS NULL OR cost_usd <= 0)
  AND COALESCE(tokens_in, tokens_out, tokens_cache_rd, tokens_cache_wr) IS NOT NULL`

// 前 7 个索引没有查询走（origin_cursor 还与 UNIQUE(origin_host, origin_seq) 重复），每写一行却都要维护一遍。
// span_id 全量索引最大，键是散列，写一行就弄脏一页；唯一用它的查询（recall 由关联边找会话）只会命中会话级事件，换成只收这类事件的小索引。
// 打开库时改，不升版本号：旧版程序照样能开同一个库。
export const INDEX_DIET_SQL = `
${['origin_cursor', 'trace_span', 'parent_span', 'project_seq', 'project_ts', 'source_seq', 'cost_cover'].map(name => `DROP INDEX IF EXISTS idx_te_${name};`).join('\n')}
DROP INDEX IF EXISTS idx_trace_events_span_id;
CREATE INDEX IF NOT EXISTS idx_te_session_span ON trace_events(span_id, session_id) WHERE kind IN ('session.start', 'session.created');
CREATE INDEX IF NOT EXISTS idx_te_uncosted ON trace_events(session_id) WHERE ${UNCOSTED_CALL};
`

export const IMMUTABLE_TRIGGERS_SQL = `
CREATE TRIGGER IF NOT EXISTS te_immutable_update
BEFORE UPDATE ON trace_events
BEGIN
  SELECT RAISE(ABORT, 'DESK_TRACE_IMMUTABLE: trace_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS te_immutable_delete
BEFORE DELETE ON trace_events
BEGIN
  SELECT RAISE(ABORT, 'DESK_TRACE_IMMUTABLE: trace_events is append-only');
END;
`

export const SOURCE_FILES_SQL = `
CREATE TABLE IF NOT EXISTS source_files (
  file_id INTEGER PRIMARY KEY AUTOINCREMENT,
  path    TEXT NOT NULL UNIQUE
) STRICT;
`
// Per-session model usage rollup (aggregated alongside usage_daily_rollup with identical dedup/reversal rules).
const SESSION_MODEL_USAGE_SQL = `
CREATE TABLE IF NOT EXISTS session_model_usage (
  session_id       TEXT NOT NULL,
  source_app       TEXT NOT NULL DEFAULT '',
  provider         TEXT NOT NULL DEFAULT '',
  model            TEXT NOT NULL DEFAULT '',
  billing_source   TEXT NOT NULL DEFAULT '',
  calls            INTEGER NOT NULL DEFAULT 0,
  tokens_in        INTEGER NOT NULL DEFAULT 0,
  tokens_out       INTEGER NOT NULL DEFAULT 0,
  tokens_cache_rd  INTEGER NOT NULL DEFAULT 0,
  tokens_cache_wr  INTEGER NOT NULL DEFAULT 0,
  tokens_reasoning INTEGER NOT NULL DEFAULT 0,
  cost_usd         REAL NOT NULL DEFAULT 0,
  duration_ms      INTEGER NOT NULL DEFAULT 0,
  duration_calls   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (session_id, source_app, provider, model, billing_source)
) WITHOUT ROWID;
`
const SESSION_USAGE_COLUMNS = ['calls', 'tokens_in', 'tokens_out', 'tokens_cache_rd', 'tokens_cache_wr', 'tokens_reasoning', 'cost_usd', 'duration_ms', 'duration_calls']
// 会话在干活的事件：gov.*（挂在会话上的监控）不算；session.* 里只有开场（start、created）算，归档、删除、改名这类管理动作不算
const SESSION_ACTIVITY_SQL = "kind NOT LIKE 'gov.%' AND (kind NOT LIKE 'session.%' OR kind IN ('session.start', 'session.created'))"

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS trace_events (
  seq              INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id         TEXT NOT NULL UNIQUE,
  trace_id         TEXT NOT NULL,
  span_id          TEXT NOT NULL,
  parent_span_id   TEXT,
  link_confidence  TEXT NOT NULL DEFAULT 'exact',
  source_kind      TEXT NOT NULL,
  source_app       TEXT NOT NULL,
  origin_host      TEXT NOT NULL,
  origin_seq       INTEGER NOT NULL,
  lamport_ts       INTEGER NOT NULL DEFAULT 0,
  project_id       TEXT,
  session_id       TEXT,
  ticket_id        TEXT,
  group_id         TEXT,
  kind             TEXT NOT NULL,
  actor            TEXT NOT NULL,
  provider         TEXT,
  model            TEXT,
  status           TEXT NOT NULL DEFAULT 'ok',
  ts_ms            INTEGER NOT NULL,
  duration_ms      INTEGER,
  billing_source   TEXT,
  tokens_in        INTEGER,
  tokens_out       INTEGER,
  tokens_cache_rd  INTEGER,
  tokens_cache_wr  INTEGER,
  tokens_reasoning INTEGER,
  cost_usd         REAL,
  summary_text     TEXT,
  attrs_json       TEXT NOT NULL DEFAULT '{}',
  raw_ref_json     TEXT,
  content_hash     TEXT,
  prev_hash        TEXT,
  attrs_zst        BLOB,
  raw_zst          BLOB,
  UNIQUE(origin_host, origin_seq)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_te_ts_desc       ON trace_events(ts_ms DESC, seq DESC);
CREATE INDEX IF NOT EXISTS idx_te_ticket_seq    ON trace_events(ticket_id, seq ASC) WHERE ticket_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_te_session_ts    ON trace_events(session_id, ts_ms ASC) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_te_source_ts     ON trace_events(source_kind, source_app, ts_ms DESC);
${DESK_CORE_INDEX_SQL}
${TOPIC_RELATION_INDEX_SQL}
${IMMUTABLE_TRIGGERS_SQL}
${SOURCE_FILES_SQL}

CREATE VIRTUAL TABLE IF NOT EXISTS trace_events_fts USING fts5(
  summary_text,
  kind,
  source_app,
  model,
  actor,
  content='trace_events',
  content_rowid='seq',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS te_fts_after_insert
AFTER INSERT ON trace_events
BEGIN
  INSERT INTO trace_events_fts(rowid, summary_text, kind, source_app, model, actor)
  VALUES (
    NEW.seq,
    COALESCE(NEW.summary_text, ''),
    NEW.kind,
    NEW.source_app,
    COALESCE(NEW.model, ''),
    NEW.actor
  );
END;

CREATE TABLE IF NOT EXISTS trace_links (
  link_id       TEXT PRIMARY KEY,
  from_span_id  TEXT NOT NULL,
  to_span_id    TEXT NOT NULL,
  trace_id      TEXT NOT NULL,
  relation      TEXT NOT NULL,
  confidence    TEXT NOT NULL CHECK (confidence IN ('exact', 'inferred')),
  evidence_json TEXT NOT NULL DEFAULT '{}',
  created_ms    INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_tl_trace ON trace_links(trace_id);
CREATE INDEX IF NOT EXISTS idx_tl_from  ON trace_links(from_span_id);
CREATE INDEX IF NOT EXISTS idx_tl_to    ON trace_links(to_span_id);

CREATE TABLE IF NOT EXISTS collector_cursors (
  collector_id      TEXT NOT NULL,
  source_path       TEXT NOT NULL,
  file_identity     TEXT NOT NULL,
  byte_offset       INTEGER NOT NULL DEFAULT 0,
  row_watermark     TEXT,
  line_no           INTEGER NOT NULL DEFAULT 0,
  mtime_ms          INTEGER NOT NULL DEFAULT 0,
  file_size         INTEGER NOT NULL DEFAULT 0,
  head_hash         TEXT,
  parser_state_json TEXT NOT NULL DEFAULT '{}',
  updated_ms        INTEGER NOT NULL,
  PRIMARY KEY (collector_id, source_path)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS tickets_view (
  ticket_id        TEXT PRIMARY KEY,
  project_id       TEXT,
  status           TEXT NOT NULL,
  role             TEXT,
  title            TEXT,
  short_title      TEXT,
  goal_id          TEXT,
  group_id         TEXT,
  from_chat        TEXT,
  assigned_runtime TEXT,
  actual_runtime   TEXT,
  session_id       TEXT,
  session_ids_json TEXT NOT NULL DEFAULT '[]',
  needs_verdict    INTEGER NOT NULL DEFAULT 0,
  stalled          INTEGER NOT NULL DEFAULT 0,
  blocked_by_json  TEXT NOT NULL DEFAULT '[]',
  waiting_on_json  TEXT NOT NULL DEFAULT '[]',
  last_event_seq   INTEGER NOT NULL DEFAULT 0,
  created_ms       INTEGER NOT NULL,
  updated_ms       INTEGER NOT NULL,
  card_json        TEXT NOT NULL DEFAULT '{}'
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_tickets_status_updated  ON tickets_view(status, updated_ms DESC);
CREATE INDEX IF NOT EXISTS idx_tickets_project_updated ON tickets_view(project_id, updated_ms DESC) WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tickets_goal            ON tickets_view(goal_id) WHERE goal_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS deliveries (
  reader_key     TEXT NOT NULL,
  event_id       TEXT NOT NULL,
  status         TEXT NOT NULL,
  attempts       INTEGER NOT NULL DEFAULT 0,
  instance_id    TEXT,
  lease_until_ms INTEGER,
  updated_ms     INTEGER NOT NULL,
  meta_json      TEXT,
  PRIMARY KEY (reader_key, event_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_deliveries_active ON deliveries(status, lease_until_ms) WHERE status = 'claimed';

CREATE TABLE IF NOT EXISTS sessions_view (
  session_id        TEXT PRIMARY KEY,
  source_kind       TEXT NOT NULL,
  source_app        TEXT NOT NULL,
  origin_host       TEXT NOT NULL,
  trace_id          TEXT NOT NULL,
  parent_session_id TEXT,
  project_id        TEXT,
  cwd               TEXT,
  entry             TEXT,
  title             TEXT NOT NULL DEFAULT '',
  first_preview     TEXT,
  last_preview      TEXT,
  last_model        TEXT,
  turn_count        INTEGER NOT NULL DEFAULT 0,
  tool_count        INTEGER NOT NULL DEFAULT 0,
  tokens_in         INTEGER NOT NULL DEFAULT 0,
  tokens_out        INTEGER NOT NULL DEFAULT 0,
  tokens_cache_rd   INTEGER NOT NULL DEFAULT 0,
  tokens_cache_wr   INTEGER NOT NULL DEFAULT 0,
  cost_usd          REAL NOT NULL DEFAULT 0,
  started_ms        INTEGER NOT NULL,
  last_ms           INTEGER NOT NULL,
  source_path       TEXT,
  state             TEXT NOT NULL DEFAULT 'active'
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_sv_last_ms   ON sessions_view(last_ms DESC);
CREATE INDEX IF NOT EXISTS idx_sv_source_ms ON sessions_view(source_app, last_ms DESC);
CREATE INDEX IF NOT EXISTS idx_sv_trace     ON sessions_view(trace_id);
CREATE INDEX IF NOT EXISTS idx_sv_project   ON sessions_view(project_id, last_ms DESC) WHERE project_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS session_leases (
  session_id          TEXT PRIMARY KEY,
  active_host         TEXT NOT NULL,
  active_product      TEXT,
  lease_epoch         INTEGER NOT NULL DEFAULT 1,
  lease_expires_ms    INTEGER NOT NULL,
  head_event_id       TEXT,
  checkpoint_event_id TEXT,
  draft_json          TEXT NOT NULL DEFAULT '{}',
  wip_git_ref         TEXT,
  wip_base_commit     TEXT,
  read_cursors_json   TEXT NOT NULL DEFAULT '{}',
  external_ref_json   TEXT,
  updated_ms          INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_sl_host ON session_leases(active_host, lease_expires_ms);

CREATE TABLE IF NOT EXISTS usage_daily_rollup (
  local_day        TEXT NOT NULL,
  project_id       TEXT NOT NULL DEFAULT '',
  source_kind      TEXT NOT NULL DEFAULT '',
  source_app       TEXT NOT NULL DEFAULT '',
  provider         TEXT NOT NULL DEFAULT '',
  model            TEXT NOT NULL DEFAULT '',
  billing_source   TEXT NOT NULL DEFAULT '',
  calls            INTEGER NOT NULL DEFAULT 0,
  tokens_in        INTEGER NOT NULL DEFAULT 0,
  tokens_out       INTEGER NOT NULL DEFAULT 0,
  tokens_cache_rd  INTEGER NOT NULL DEFAULT 0,
  tokens_cache_wr  INTEGER NOT NULL DEFAULT 0,
  tokens_reasoning INTEGER NOT NULL DEFAULT 0,
  cost_usd         REAL NOT NULL DEFAULT 0,
  updated_ms       INTEGER NOT NULL,
  PRIMARY KEY (local_day, project_id, source_kind, source_app, provider, model, billing_source)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_udr_day_provider ON usage_daily_rollup(local_day, provider, model);
${SESSION_MODEL_USAGE_SQL}
CREATE TABLE IF NOT EXISTS plugin_kv (
  plugin_id  TEXT NOT NULL,
  ns_key     TEXT NOT NULL,
  val_json   TEXT NOT NULL,
  updated_ms INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, ns_key)
) WITHOUT ROWID;
`

// 老库的升级步骤：下标 i 把库从版本 i + 1 升到 i + 2。新库按 SCHEMA_SQL 一次建到最新，不走这里。
// 只许往后加，已经发出去的步骤不改：改了的话，升过的库和没升过的库会长得不一样。
const SCHEMA_MIGRATIONS = [
  DESK_CORE_INDEX_SQL, // 1 → 2
  // 2 → 3：表是空的，历史由用量投影重算补齐；进度键一并清掉，退回版本 2 再升上来也会重算
  `${SESSION_MODEL_USAGE_SQL}\nDELETE FROM plugin_kv WHERE plugin_id = '_system.usage' AND ns_key = 'projected_seq_v3';`,
  TOPIC_RELATION_INDEX_SQL, // 3 → 4：补齐 span_id 与主题关联 kind 局部索引，消除 readTopicRelations 全表扫描
  db => ensureCompressionColumns(db), // 4 → 5：路径字典表 source_files + Zstd 列压缩 (attrs_zst, raw_zst)，阻止不兼容旧版直读未解压 BLOB
]
export const HOST_DB_SCHEMA_VERSION = SCHEMA_MIGRATIONS.length + 1 // 存原始事件与状态表，用 PRAGMA user_version 管版本迁移

function readUserVersion(db) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
}

// 把库升到当前版本：空库整份建表，老库按版本号一步一步补，每步一个事务（版本号和这一步的改动一起提交或一起回滚）。
function migrateSchema(db) {
  for (;;) {
    db.exec('BEGIN IMMEDIATE')
    try {
      // 拿到写锁之后再读版本号：两个进程同时启动时，后到的那个看到的是前一个升完的结果
      const version = readUserVersion(db)
      if (version >= HOST_DB_SCHEMA_VERSION) {
        db.exec('COMMIT')
        return
      }
      if (version === 0) {
        db.exec(SCHEMA_SQL)
      } else {
        const step = SCHEMA_MIGRATIONS[version - 1]
        if (typeof step === 'function') step(db)
        else db.exec(step)
      }
      db.exec(`PRAGMA user_version = ${version === 0 ? HOST_DB_SCHEMA_VERSION : version + 1}`)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}

const INSERT_EVENT_TAIL = `INTO trace_events (
  event_id, trace_id, span_id, parent_span_id, link_confidence,
  source_kind, source_app, origin_host, origin_seq, lamport_ts,
  project_id, session_id, ticket_id, group_id,
  kind, actor, provider, model, status,
  ts_ms, duration_ms, billing_source,
  tokens_in, tokens_out, tokens_cache_rd, tokens_cache_wr, tokens_reasoning, cost_usd,
  summary_text, attrs_json, raw_ref_json, content_hash, prev_hash, attrs_zst, raw_zst
) VALUES (
  ?, ?, ?, ?, ?,
  ?, ?, ?, ?, ?,
  ?, ?, ?, ?,
  ?, ?, ?, ?, ?,
  ?, ?, ?,
  ?, ?, ?, ?, ?, ?,
  ?, ?, ?, ?, ?, ?, ?
)`

export function ensureCompressionColumns(db) {
  db.exec(SOURCE_FILES_SQL)
  const cols = new Set(db.prepare("SELECT name FROM pragma_table_info('trace_events')").all().map(r => r.name))
  if (!cols.has('attrs_zst')) db.exec('ALTER TABLE trace_events ADD COLUMN attrs_zst BLOB;')
  if (!cols.has('raw_zst')) db.exec('ALTER TABLE trace_events ADD COLUMN raw_zst BLOB;')
}

export {
  INSERT_EVENT_TAIL,
  LEGACY_CHAT_USAGE,
  USAGE_SEQ_KEY,
  SESSION_USAGE_COLUMNS,
  SESSION_ACTIVITY_SQL,
  SCHEMA_SQL,
  readUserVersion,
  migrateSchema,
}
