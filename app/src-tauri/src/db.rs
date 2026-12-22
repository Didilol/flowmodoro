//! Local SQLite file: the focus log (sessions, steps, events), the thought drawer,
//! and a snapshot of the live state.

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;

use crate::state::{Snapshot, now_ms};

/// Unreviewed thoughts disappear on their own after this.
const DRAWER_MAX_AGE_MS: u64 = 7 * 24 * 3600 * 1000;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  tutorial INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  outcome TEXT,          -- concluida | guardada | soltou
  elapsed_ms INTEGER
);
CREATE TABLE IF NOT EXISTS steps (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id),
  text TEXT NOT NULL,
  kind TEXT NOT NULL,
  marker TEXT,           -- video minute or reference count
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  session_id INTEGER,
  kind TEXT NOT NULL,
  detail TEXT,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS thoughts (
  id INTEGER PRIMARY KEY,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  outcome TEXT           -- virou_tarefa | apagado | expirou
);
CREATE TABLE IF NOT EXISTS plan (
  id INTEGER PRIMARY KEY,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  outcome TEXT,          -- comecou | removido | feito | soltou
  day TEXT,              -- local date it's meant for, YYYY-MM-DD
  postponed INTEGER NOT NULL DEFAULT 0,
  first_step TEXT
);
-- What repeats during the week. Unmarked days don't pile up: they only show in Semanas.
CREATE TABLE IF NOT EXISTS routine (
  id INTEGER PRIMARY KEY,
  text TEXT NOT NULL,
  moment TEXT NOT NULL,  -- manha | tarde | noite | qualquer
  days INTEGER NOT NULL, -- weekdays as bits: 1 = domingo, 2 = segunda … 64 = sábado
  at_min INTEGER,        -- optional time of day, in minutes
  first_step TEXT,
  waiting INTEGER NOT NULL DEFAULT 0, -- 1 = esperando vaga
  created_at INTEGER NOT NULL,
  rooted_at INTEGER,
  removed_at INTEGER
);
CREATE TABLE IF NOT EXISTS routine_log (
  routine_id INTEGER NOT NULL REFERENCES routine(id),
  day TEXT NOT NULL,     -- local date, YYYY-MM-DD
  status TEXT NOT NULL,  -- feito | hoje_nao
  session_id INTEGER,
  at INTEGER NOT NULL,
  PRIMARY KEY (routine_id, day)
);
-- Live state ('state') and small settings, one JSON or text value per key.
CREATE TABLE IF NOT EXISTS snapshot (
  key TEXT PRIMARY KEY,
  json TEXT NOT NULL
);
";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Thought {
    pub id: i64,
    pub text: String,
    pub created_at: u64,
}

/// A task with a day. It stays until started, done, dropped or removed; a day that passes
/// without it asks where it goes next (see routine.rs).
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanItem {
    pub id: i64,
    pub text: String,
    pub created_at: u64,
    pub day: String,
    pub postponed: i64,
    pub first_step: Option<String>,
}

const PLAN_COLUMNS: &str = "id, text, created_at, day, postponed, first_step";

fn plan_row(r: &rusqlite::Row) -> rusqlite::Result<PlanItem> {
    Ok(PlanItem {
        id: r.get(0)?,
        text: r.get(1)?,
        created_at: r.get::<_, i64>(2)? as u64,
        day: r.get(3)?,
        postponed: r.get(4)?,
        first_step: r.get(5)?,
    })
}

/// A task finished in the requested time range, with how long each step took.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoneItem {
    #[serde(skip)]
    pub id: i64,
    pub title: String,
    pub tutorial: bool,
    pub started_at: u64,
    pub ended_at: u64,
    pub elapsed_ms: u64,
    pub steps: Vec<DoneStep>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoneStep {
    pub text: String,
    pub kind: String,
    pub marker: Option<String>,
    pub ms: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DaySummary {
    pub done: Vec<DoneItem>,
    /// Time on every task that ended in the range, finished or not.
    pub focus_ms: u64,
    pub steps_done: u32,
}

pub struct Db(Mutex<Connection>);

/// Logging must never take the app down; report and carry on.
pub(crate) fn warn<T>(result: rusqlite::Result<T>) -> Option<T> {
    result.map_err(|e| eprintln!("[db] {e}")).ok()
}

impl Db {
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        let conn = Connection::open(path)?;
        // Lists made before tasks had a day: their items are for today.
        let old_plan = conn.prepare("SELECT 1 FROM pragma_table_info('plan')")?.exists([])?
            && !conn.prepare("SELECT 1 FROM pragma_table_info('plan') WHERE name = 'day'")?.exists([])?;
        if old_plan {
            conn.execute_batch(
                "ALTER TABLE plan ADD COLUMN day TEXT;
                 ALTER TABLE plan ADD COLUMN postponed INTEGER NOT NULL DEFAULT 0;
                 ALTER TABLE plan ADD COLUMN first_step TEXT;",
            )?;
        }
        conn.execute_batch(SCHEMA)?;
        conn.execute("UPDATE plan SET day = ?1 WHERE day IS NULL", [crate::routine::ymd(crate::routine::today())])?;
        Ok(Self(Mutex::new(conn)))
    }

    pub(crate) fn conn(&self) -> MutexGuard<'_, Connection> {
        self.0.lock().unwrap()
    }

    pub fn start_session(&self, title: &str, tutorial: bool) -> i64 {
        let c = self.conn();
        warn(c.execute(
            "INSERT INTO sessions (title, tutorial, started_at) VALUES (?1, ?2, ?3)",
            params![title, tutorial, now_ms() as i64],
        ));
        c.last_insert_rowid()
    }

    pub fn end_session(&self, id: i64, outcome: &str, elapsed_ms: u64) {
        warn(self.conn().execute(
            "UPDATE sessions SET ended_at = ?1, outcome = ?2, elapsed_ms = ?3 WHERE id = ?4",
            params![now_ms() as i64, outcome, elapsed_ms as i64, id],
        ));
    }

    pub fn begin_step(&self, session_id: i64, text: &str, kind: &str) -> i64 {
        let c = self.conn();
        warn(c.execute(
            "INSERT INTO steps (session_id, text, kind, started_at) VALUES (?1, ?2, ?3, ?4)",
            params![session_id, text, kind, now_ms() as i64],
        ));
        c.last_insert_rowid()
    }

    /// Idempotent: a step that already ended keeps its first end time.
    pub fn end_step(&self, id: i64, marker: Option<&str>) {
        warn(self.conn().execute(
            "UPDATE steps SET ended_at = ?1, marker = COALESCE(?2, marker) WHERE id = ?3 AND ended_at IS NULL",
            params![now_ms() as i64, marker, id],
        ));
    }

    pub fn event(&self, session_id: Option<i64>, kind: &str, detail: Option<&str>) {
        warn(self.conn().execute(
            "INSERT INTO events (session_id, kind, detail, at) VALUES (?1, ?2, ?3, ?4)",
            params![session_id, kind, detail, now_ms() as i64],
        ));
    }

    pub fn add_thought(&self, text: &str) -> Thought {
        let created_at = now_ms();
        let c = self.conn();
        warn(c.execute(
            "INSERT INTO thoughts (text, created_at) VALUES (?1, ?2)",
            params![text, created_at as i64],
        ));
        Thought { id: c.last_insert_rowid(), text: text.to_string(), created_at }
    }

    pub fn open_thoughts(&self) -> Vec<Thought> {
        let c = self.conn();
        let now = now_ms();
        warn(c.execute(
            "UPDATE thoughts SET resolved_at = ?1, outcome = 'expirou' WHERE resolved_at IS NULL AND created_at < ?2",
            params![now as i64, now.saturating_sub(DRAWER_MAX_AGE_MS) as i64],
        ));
        let Some(mut stmt) = warn(c.prepare(
            "SELECT id, text, created_at FROM thoughts WHERE resolved_at IS NULL ORDER BY created_at",
        )) else {
            return Vec::new();
        };
        let rows = stmt.query_map([], |r| {
            Ok(Thought { id: r.get(0)?, text: r.get(1)?, created_at: r.get::<_, i64>(2)? as u64 })
        });
        warn(rows).map(|rows| rows.filter_map(Result::ok).collect()).unwrap_or_default()
    }

    /// Marks a thought as handled and returns its text.
    pub fn resolve_thought(&self, id: i64, outcome: &str) -> Option<String> {
        let c = self.conn();
        let text: Option<String> = warn(
            c.query_row(
                "SELECT text FROM thoughts WHERE id = ?1 AND resolved_at IS NULL",
                [id],
                |r| r.get(0),
            )
            .optional(),
        )
        .flatten();
        if text.is_some() {
            warn(c.execute(
                "UPDATE thoughts SET resolved_at = ?1, outcome = ?2 WHERE id = ?3",
                params![now_ms() as i64, outcome, id],
            ));
        }
        text
    }

    pub fn add_plan(&self, text: &str, day: &str) -> PlanItem {
        let created_at = now_ms();
        let c = self.conn();
        warn(c.execute(
            "INSERT INTO plan (text, created_at, day) VALUES (?1, ?2, ?3)",
            params![text, created_at as i64, day],
        ));
        PlanItem {
            id: c.last_insert_rowid(),
            text: text.to_string(),
            created_at,
            day: day.to_string(),
            postponed: 0,
            first_step: None,
        }
    }

    /// Every task not yet started, done or let go, by day.
    pub fn open_plan(&self) -> Vec<PlanItem> {
        let c = self.conn();
        let Some(mut stmt) = warn(c.prepare(&format!(
            "SELECT {PLAN_COLUMNS} FROM plan WHERE resolved_at IS NULL ORDER BY day, created_at"
        ))) else {
            return Vec::new();
        };
        let rows = stmt.query_map([], plan_row);
        warn(rows).map(|rows| rows.filter_map(Result::ok).collect()).unwrap_or_default()
    }

    pub fn plan_item(&self, id: i64) -> Option<PlanItem> {
        warn(
            self.conn()
                .query_row(
                    &format!("SELECT {PLAN_COLUMNS} FROM plan WHERE id = ?1 AND resolved_at IS NULL"),
                    [id],
                    plan_row,
                )
                .optional(),
        )
        .flatten()
    }

    /// Moving it later counts as putting it off; pulling it earlier doesn't.
    pub fn set_plan_day(&self, id: i64, day: &str) -> bool {
        let Some(item) = self.plan_item(id) else { return false };
        let later = day > item.day.as_str();
        warn(self.conn().execute(
            "UPDATE plan SET day = ?1, postponed = postponed + ?2 WHERE id = ?3",
            params![day, later as i64, id],
        ));
        later
    }

    pub fn set_plan_first_step(&self, id: i64, step: &str) {
        warn(self.conn().execute("UPDATE plan SET first_step = ?1 WHERE id = ?2", params![step, id]));
    }

    pub fn plan_text(&self, id: i64) -> Option<String> {
        warn(
            self.conn()
                .query_row("SELECT text FROM plan WHERE id = ?1 AND resolved_at IS NULL", [id], |r| r.get(0))
                .optional(),
        )
        .flatten()
    }

    pub fn resolve_plan(&self, id: i64, outcome: &str) {
        warn(self.conn().execute(
            "UPDATE plan SET resolved_at = ?1, outcome = ?2 WHERE id = ?3 AND resolved_at IS NULL",
            params![now_ms() as i64, outcome, id],
        ));
    }

    /// What got done between two instants (the frontend knows the local day bounds).
    pub fn day(&self, from: u64, to: u64) -> DaySummary {
        let c = self.conn();
        let range = params![from as i64, to as i64];
        let mut done = warn(c.prepare(
            "SELECT id, title, tutorial, started_at, ended_at, COALESCE(elapsed_ms, 0)
             FROM sessions
             WHERE outcome = 'concluida' AND ended_at >= ?1 AND ended_at < ?2
             ORDER BY ended_at",
        ))
        .and_then(|mut stmt| {
            let rows = stmt.query_map(range, |r| {
                Ok(DoneItem {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    tutorial: r.get(2)?,
                    started_at: r.get::<_, i64>(3)? as u64,
                    ended_at: r.get::<_, i64>(4)? as u64,
                    elapsed_ms: r.get::<_, i64>(5)? as u64,
                    steps: Vec::new(),
                })
            });
            warn(rows).map(|rows| rows.filter_map(Result::ok).collect::<Vec<_>>())
        })
        .unwrap_or_default();
        // A resumed step gets a new row, so the same text can appear twice: add them up.
        if let Some(mut stmt) = warn(c.prepare(
            "SELECT text, kind, MAX(marker), SUM(ended_at - started_at)
             FROM steps WHERE session_id = ?1 AND ended_at IS NOT NULL
             GROUP BY text, kind ORDER BY MIN(started_at)",
        )) {
            for item in &mut done {
                let rows = stmt.query_map([item.id], |r| {
                    Ok(DoneStep {
                        text: r.get(0)?,
                        kind: r.get(1)?,
                        marker: r.get(2)?,
                        ms: r.get::<_, i64>(3)?.max(0) as u64,
                    })
                });
                item.steps = warn(rows).map(|rows| rows.filter_map(Result::ok).collect()).unwrap_or_default();
            }
        }
        let focus_ms: i64 = warn(c.query_row(
            "SELECT COALESCE(SUM(elapsed_ms), 0) FROM sessions WHERE ended_at >= ?1 AND ended_at < ?2",
            range,
            |r| r.get(0),
        ))
        .unwrap_or(0);
        let steps_done = warn(c.query_row(
            "SELECT COUNT(*) FROM events WHERE kind = 'passo_concluido' AND at >= ?1 AND at < ?2",
            range,
            |r| r.get(0),
        ))
        .unwrap_or(0);
        DaySummary { done, focus_ms: focus_ms as u64, steps_done }
    }

    pub fn setting(&self, key: &str) -> Option<String> {
        warn(
            self.conn()
                .query_row("SELECT json FROM snapshot WHERE key = ?1", [key], |r| r.get(0))
                .optional(),
        )
        .flatten()
    }

    pub fn set_setting(&self, key: &str, value: &str) {
        warn(self.conn().execute(
            "INSERT OR REPLACE INTO snapshot (key, json) VALUES (?1, ?2)",
            params![key, value],
        ));
    }

    pub fn save_snapshot(&self, snapshot: &Snapshot) {
        let Ok(json) = serde_json::to_string(snapshot) else { return };
        warn(self.conn().execute(
            "INSERT OR REPLACE INTO snapshot (key, json) VALUES ('state', ?1)",
            [json],
        ));
    }

    pub fn load_snapshot(&self) -> Option<Snapshot> {
        let json: String = warn(
            self.conn()
                .query_row("SELECT json FROM snapshot WHERE key = 'state'", [], |r| r.get(0))
                .optional(),
        )
        .flatten()?;
        serde_json::from_str(&json).map_err(|e| eprintln!("[db] snapshot ilegível: {e}")).ok()
    }
}
