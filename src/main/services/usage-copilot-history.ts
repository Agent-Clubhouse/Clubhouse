import * as fs from 'fs';
import type { DatabaseSync as ReadOnlyDatabase, SQLOutputValue } from 'node:sqlite';

const MAX_ROWS = 5000;
const COLUMNS = [
  'id', 'session_id', 'event_id', 'created_at', 'model', 'input_tokens', 'output_tokens',
  'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens', 'duration_ms',
] as const;

type SqliteUsageRow = Pick<Record<string, SQLOutputValue>, Exclude<(typeof COLUMNS)[number], 'id'>>;

function descriptorURI(fd: number): string | undefined {
  if (process.platform === 'darwin') return `file:/dev/fd/${fd}?mode=ro&immutable=1`;
  if (process.platform === 'linux') return `file:/proc/self/fd/${fd}?mode=ro&immutable=1`;
  return undefined;
}

/**
 * Query only the built-in Copilot usage table, through an already checked FD.
 * An immutable read neither owns the DB nor opens its WAL. A writer changing
 * the main file during the read invalidates the entire snapshot.
 */
export function readCopilotSqliteUsage(fd: number): { rows: SqliteUsageRow[]; bounded: boolean } | undefined {
  const uri = descriptorURI(fd);
  if (!uri) return undefined;
  const first = fs.fstatSync(fd);
  let db: ReadOnlyDatabase | undefined;
  try {
    const sqlite = process.getBuiltinModule('node:sqlite');
    if (!sqlite?.DatabaseSync) return undefined;
    db = new sqlite.DatabaseSync(uri, { readOnly: true, allowExtension: false });
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY');
    const table = db.prepare("SELECT type, wr FROM pragma_table_list('assistant_usage_events') WHERE schema = 'main'").get();
    if (table?.type !== 'table' || table.wr !== 0) return undefined;
    const columns = db.prepare("SELECT name, type, pk, hidden FROM pragma_table_xinfo('assistant_usage_events')").all();
    if (!COLUMNS.every((name) => columns.some((column) => column.name === name && column.hidden === 0))
      || !columns.some((column) => column.name === 'id' && column.type === 'INTEGER' && column.pk === 1)) return undefined;

    // The rowid primary key bounds work without a table sort. Length-check
    // strings in SQLite and project only scalar metadata, never SELECT *.
    const rows = db.prepare(`
      SELECT CASE WHEN typeof(session_id) = 'text' AND length(session_id) <= 128 THEN session_id END AS session_id,
        CASE WHEN typeof(event_id) = 'text' AND length(event_id) <= 128 THEN event_id END AS event_id,
        CASE WHEN typeof(created_at) = 'text' AND length(created_at) <= 64 THEN created_at END AS created_at,
        CASE WHEN typeof(model) = 'text' AND length(model) <= 128 THEN model END AS model,
        CASE WHEN typeof(input_tokens) = 'integer' THEN input_tokens END AS input_tokens,
        CASE WHEN typeof(output_tokens) = 'integer' THEN output_tokens END AS output_tokens,
        CASE WHEN typeof(cache_read_tokens) = 'integer' THEN cache_read_tokens END AS cache_read_tokens,
        CASE WHEN typeof(cache_write_tokens) = 'integer' THEN cache_write_tokens END AS cache_write_tokens,
        CASE WHEN typeof(reasoning_tokens) = 'integer' THEN reasoning_tokens END AS reasoning_tokens,
        CASE WHEN typeof(duration_ms) = 'integer' THEN duration_ms END AS duration_ms
      FROM main.assistant_usage_events ORDER BY id DESC LIMIT ?
    `).all(MAX_ROWS + 1) as SqliteUsageRow[];
    const last = fs.fstatSync(fd);
    if (first.size !== last.size || first.mtimeMs !== last.mtimeMs || first.ctimeMs !== last.ctimeMs) return undefined;
    return { rows: rows.slice(0, MAX_ROWS), bounded: rows.length > MAX_ROWS };
  } catch {
    // telemetry-exempt: an unsupported build, schema, or concurrent writer is
    // reported by the caller without provider paths or SQLite diagnostics.
    return undefined;
  } finally {
    db?.close();
  }
}
