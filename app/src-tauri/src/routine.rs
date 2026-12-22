//! Rotina: what repeats during the week, the tasks that have a day, the weekly look back and
//! what the reminders need. "Today" is the person's local calendar day, decided here so every
//! window agrees on it.
//!
//! Firm, never punishing: a task whose day passed asks where it goes (it never slides along on
//! its own), the third time it's put off becomes a conversation, and a routine item that isn't
//! happening gets adjusted. The routine itself never piles up: a day not done only shows as an
//! empty dot in "Semanas".

use std::collections::HashMap;

use chrono::{DateTime, Datelike, Days, Local, NaiveDate, Timelike, Weekday};
use rusqlite::{OptionalExtension, params};
use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use crate::commands::{AppState, BoxExtra, Res, commit, open_box_extra, state_view};
use crate::db::{Db, PlanItem, warn};
use crate::reminders::{Deferred, RemindersCheck};
use crate::state::{Task, now_ms};

pub const MOMENTS: [&str; 4] = ["manha", "tarde", "noite", "qualquer"];
const DEFAULT_STARTS: [u32; 3] = [8 * 60, 13 * 60, 19 * 60];
/// The weekly review: Sunday at 20:00.
pub const REVIEW_MIN: u32 = 20 * 60;
/// The routine starts with this many slots; each item that takes root opens one more.
const BASE_SLOTS: usize = 3;
/// Taking root and seeds both look at the last two weeks.
const WINDOW: i64 = 14;
const ROOT_SHARE: f64 = 0.7;
const ROOT_MIN_DUE: u32 = 4;
/// The same task finished on this many different days becomes a routine suggestion.
const SEED_DAYS: usize = 3;
const SEED_SNOOZE_MS: u64 = 30 * 24 * 3600 * 1000;
/// "Não está pegando": not done in 4 of the last 5 times it was due.
const STRUGGLE_LOOK: u32 = 5;
const STRUGGLE_MISSES: u32 = 4;
/// Every third "Hoje não" in a row asks about adjusting it.
const SKIPS_IN_A_ROW: u32 = 3;
const SUGGEST_MAX: usize = 3;
/// Items that took root and are still to be celebrated, as "id:ms,id:ms".
const ROOT_NEWS: &str = "root_news";
const ROOT_NEWS_MS: u64 = 3 * 24 * 3600 * 1000;

// ---------- days ----------

pub fn today() -> NaiveDate {
    Local::now().date_naive()
}

pub fn minutes_now() -> u32 {
    let now = Local::now();
    now.hour() * 60 + now.minute()
}

pub fn ymd(d: NaiveDate) -> String {
    d.format("%Y-%m-%d").to_string()
}

fn parse_ymd(s: &str) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(s, "%Y-%m-%d").ok()
}

fn shift(d: NaiveDate, n: i64) -> NaiveDate {
    let days = Days::new(n.unsigned_abs());
    if n >= 0 { d.checked_add_days(days) } else { d.checked_sub_days(days) }.unwrap_or(d)
}

fn date_of(ms: u64) -> NaiveDate {
    DateTime::from_timestamp_millis(ms as i64).map_or_else(today, |t| t.with_timezone(&Local).date_naive())
}

/// Local midnight, in ms.
fn start_ms(d: NaiveDate) -> u64 {
    d.and_hms_opt(0, 0, 0)
        .and_then(|t| t.and_local_timezone(Local).earliest())
        .map_or(0, |t| t.timestamp_millis() as u64)
}

fn weekday_bit(d: NaiveDate) -> i64 {
    1 << d.weekday().num_days_from_sunday()
}

/// Weeks run Monday to Sunday, so the Sunday review closes the week.
fn week_start(d: NaiveDate) -> NaiveDate {
    shift(d, -(d.weekday().num_days_from_monday() as i64))
}

/// "8h", "8h30".
pub fn hour_label(min: u32) -> String {
    match min % 60 {
        0 => format!("{}h", min / 60),
        m => format!("{}h{m:02}", min / 60),
    }
}

/// Lowercase, no accents, single spaces: "Estudar  AÉ" and "estudar ae" are the same task.
pub fn normalize(s: &str) -> String {
    let plain: String = s
        .to_lowercase()
        .chars()
        .map(|c| match c {
            'á' | 'à' | 'â' | 'ã' | 'ä' => 'a',
            'é' | 'è' | 'ê' | 'ë' => 'e',
            'í' | 'ì' | 'î' | 'ï' => 'i',
            'ó' | 'ò' | 'ô' | 'õ' | 'ö' => 'o',
            'ú' | 'ù' | 'û' | 'ü' => 'u',
            'ç' => 'c',
            c => c,
        })
        .collect();
    plain.split_whitespace().collect::<Vec<_>>().join(" ")
}

// ---------- settings ----------

/// When manhã, tarde and noite start, in minutes.
pub fn starts(db: &Db) -> [u32; 3] {
    let saved: Option<Vec<u32>> =
        db.setting("moment_starts").map(|s| s.split(',').filter_map(|p| p.trim().parse().ok()).collect());
    match saved.as_deref() {
        Some(&[a, b, c]) if a < b && b < c && c < 24 * 60 => [a, b, c],
        _ => DEFAULT_STARTS,
    }
}

/// Before the afternoon starts it's still morning, however early.
pub fn moment_at(min: u32, s: [u32; 3]) -> &'static str {
    if min < s[1] {
        "manha"
    } else if min < s[2] {
        "tarde"
    } else {
        "noite"
    }
}

pub fn reminders_on(db: &Db) -> bool {
    db.setting("reminders").as_deref() != Some("off")
}

fn slots_unlimited_on(db: &Db) -> bool {
    db.setting("slots").as_deref() == Some("livre")
}

// ---------- rows ----------

#[derive(Clone)]
pub struct Row {
    pub id: i64,
    pub text: String,
    pub moment: String,
    pub days: i64,
    pub at_min: Option<u32>,
    pub first_step: Option<String>,
    pub waiting: bool,
    pub rooted: bool,
    created: NaiveDate,
    removed: Option<NaiveDate>,
}

impl Row {
    fn active(&self) -> bool {
        !self.waiting && self.removed.is_none()
    }

    /// Meant for that day: the right weekday, while it was in the routine.
    fn due(&self, d: NaiveDate) -> bool {
        !self.waiting && self.days & weekday_bit(d) != 0 && d >= self.created && self.removed.is_none_or(|r| d < r)
    }
}

struct Log {
    status: String,
    at: u64,
    elapsed_ms: Option<u64>,
}

impl Log {
    fn done(&self) -> bool {
        self.status == "feito"
    }
}

type Logs = HashMap<(i64, String), Log>;

impl Db {
    fn routine_rows(&self) -> Vec<Row> {
        let c = self.conn();
        let Some(mut stmt) = warn(c.prepare(
            "SELECT id, text, moment, days, at_min, first_step, waiting, rooted_at IS NOT NULL, created_at, removed_at
             FROM routine ORDER BY created_at",
        )) else {
            return Vec::new();
        };
        let rows = stmt.query_map([], |r| {
            Ok(Row {
                id: r.get(0)?,
                text: r.get(1)?,
                moment: r.get(2)?,
                days: r.get(3)?,
                at_min: r.get(4)?,
                first_step: r.get(5)?,
                waiting: r.get(6)?,
                rooted: r.get(7)?,
                created: date_of(r.get::<_, i64>(8)? as u64),
                removed: r.get::<_, Option<i64>>(9)?.map(|ms| date_of(ms as u64)),
            })
        });
        warn(rows).map(|rows| rows.filter_map(Result::ok).collect()).unwrap_or_default()
    }

    fn routine_row(&self, id: i64) -> Option<Row> {
        self.routine_rows().into_iter().find(|r| r.id == id && r.removed.is_none())
    }

    fn routine_logs(&self, from: NaiveDate) -> Logs {
        let c = self.conn();
        let Some(mut stmt) = warn(c.prepare(
            "SELECT l.routine_id, l.day, l.status, l.at, s.elapsed_ms
             FROM routine_log l LEFT JOIN sessions s ON s.id = l.session_id
             WHERE l.day >= ?1",
        )) else {
            return Logs::new();
        };
        let rows = stmt.query_map([ymd(from)], |r| {
            Ok((
                (r.get::<_, i64>(0)?, r.get::<_, String>(1)?),
                Log {
                    status: r.get(2)?,
                    at: r.get::<_, i64>(3)? as u64,
                    elapsed_ms: r.get::<_, Option<i64>>(4)?.map(|ms| ms.max(0) as u64),
                },
            ))
        });
        warn(rows).map(|rows| rows.filter_map(Result::ok).collect()).unwrap_or_default()
    }

    fn log_routine(&self, id: i64, day: &str, status: &str, session_id: Option<i64>) {
        warn(self.conn().execute(
            "INSERT OR REPLACE INTO routine_log (routine_id, day, status, session_id, at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, day, status, session_id, now_ms() as i64],
        ));
    }

    /// How many "Hoje não" in a row, counting back from the latest mark.
    fn skips_in_a_row(&self, id: i64) -> u32 {
        let c = self.conn();
        let Some(mut stmt) =
            warn(c.prepare("SELECT status FROM routine_log WHERE routine_id = ?1 ORDER BY day DESC LIMIT 30"))
        else {
            return 0;
        };
        let rows = stmt.query_map([id], |r| r.get::<_, String>(0));
        warn(rows)
            .map(|rows| rows.filter_map(Result::ok).take_while(|s| s == "hoje_nao").count() as u32)
            .unwrap_or(0)
    }

    fn week_numbers(&self, from: NaiveDate, to: NaiveDate) -> Numbers {
        let c = self.conn();
        let range = params![start_ms(from) as i64, start_ms(to) as i64];
        let count = |sql: &str| warn(c.query_row(sql, range, |r| r.get::<_, i64>(0))).unwrap_or(0);
        Numbers {
            tasks: count(
                "SELECT COUNT(*) FROM sessions WHERE outcome = 'concluida' AND ended_at >= ?1 AND ended_at < ?2",
            ) as u32,
            focus_ms: count("SELECT COALESCE(SUM(elapsed_ms), 0) FROM sessions WHERE ended_at >= ?1 AND ended_at < ?2")
                .max(0) as u64,
            steps: count("SELECT COUNT(*) FROM events WHERE kind = 'passo_concluido' AND at >= ?1 AND at < ?2") as u32,
            postponed: count("SELECT COUNT(*) FROM events WHERE kind = 'tarefa_adiada' AND at >= ?1 AND at < ?2")
                as u32,
        }
    }

    fn used_before(&self, d: NaiveDate) -> bool {
        warn(self.conn().query_row("SELECT EXISTS (SELECT 1 FROM sessions WHERE started_at < ?1)", [start_ms(d) as i64], |r| {
            r.get(0)
        }))
        .unwrap_or(false)
    }
}

/// Done and due over the `n` days ending on `end`. Today only counts once it's been marked.
fn tally(row: &Row, logs: &Logs, end: NaiveDate, n: i64, today: NaiveDate) -> (u32, u32) {
    let (mut done, mut due) = (0, 0);
    for i in 0..n {
        let d = shift(end, -i);
        if !row.due(d) {
            continue;
        }
        let log = logs.get(&(row.id, ymd(d)));
        if d >= today && log.is_none() {
            continue;
        }
        due += 1;
        done += log.is_some_and(Log::done) as u32;
    }
    (done, due)
}

/// In the routine for two weeks and done on most of the days it was due.
fn takes_root(row: &Row, logs: &Logs, today: NaiveDate) -> bool {
    if row.created > shift(today, -(WINDOW - 1)) {
        return false;
    }
    let (done, due) = tally(row, logs, today, WINDOW, today);
    due >= ROOT_MIN_DUE && done as f64 >= ROOT_SHARE * due as f64
}

/// Missed and seen over the last few times it was due, when it's mostly not happening.
fn struggle(row: &Row, logs: &Logs, today: NaiveDate) -> Option<Struggle> {
    let (mut seen, mut missed) = (0, 0);
    for i in 0..90 {
        let d = shift(today, -i);
        if d < row.created {
            break;
        }
        if !row.due(d) {
            continue;
        }
        let log = logs.get(&(row.id, ymd(d)));
        if d == today && log.is_none() {
            continue;
        }
        seen += 1;
        missed += !log.is_some_and(Log::done) as u32;
        if seen == STRUGGLE_LOOK {
            break;
        }
    }
    (seen == STRUGGLE_LOOK && missed >= STRUGGLE_MISSES).then_some(Struggle { missed, of: seen })
}

/// Marks newly rooted items. Each one waits in "root_news" until the "Feito" screen celebrates it,
/// since the overview may notice it first.
fn refresh_roots(db: &Db, rows: &mut [Row], logs: &Logs, today: NaiveDate) {
    let mut news = db.setting(ROOT_NEWS).unwrap_or_default();
    let before = news.len();
    for row in rows.iter_mut().filter(|r| r.active() && !r.rooted) {
        if takes_root(row, logs, today) {
            row.rooted = true;
            warn(db.conn().execute("UPDATE routine SET rooted_at = ?1 WHERE id = ?2", params![now_ms() as i64, row.id]));
            db.event(None, "rotina_criou_raiz", Some(&row.text));
            if !news.is_empty() {
                news.push(',');
            }
            news.push_str(&format!("{}:{}", row.id, now_ms()));
        }
    }
    if news.len() != before {
        db.set_setting(ROOT_NEWS, &news);
    }
}

/// The latest item that took root in the last few days and hasn't been celebrated.
fn root_news(db: &Db) -> Option<i64> {
    db.setting(ROOT_NEWS)?
        .split(',')
        .filter_map(|e| {
            let (id, ms) = e.split_once(':')?;
            Some((id.parse::<i64>().ok()?, ms.parse::<u64>().ok()?))
        })
        .filter(|(_, ms)| now_ms().saturating_sub(*ms) < ROOT_NEWS_MS)
        .last()
        .map(|(id, _)| id)
}

fn moment_order(m: &str) -> usize {
    MOMENTS.iter().position(|x| *x == m).unwrap_or(MOMENTS.len())
}

// ---------- views ----------

#[derive(Clone, Copy, Serialize)]
pub struct Struggle {
    missed: u32,
    of: u32,
}

#[derive(Clone, Copy, Serialize)]
pub struct Slots {
    used: usize,
    /// None: no limit ("modo monge").
    total: Option<usize>,
}

impl Slots {
    fn of(db: &Db, rows: &[Row]) -> Self {
        let active = rows.iter().filter(|r| r.active());
        let used = active.clone().count();
        let rooted = active.filter(|r| r.rooted).count();
        Slots { used, total: (!slots_unlimited_on(db)).then_some(BASE_SLOTS + rooted) }
    }

    fn full(&self) -> bool {
        self.total.is_some_and(|t| self.used >= t)
    }

    fn left(&self) -> Option<usize> {
        self.total.map(|t| t.saturating_sub(self.used))
    }
}

/// An item of the routine, for the Rotina tab and the box.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutineInfo {
    id: i64,
    text: String,
    moment: String,
    days: i64,
    at_min: Option<u32>,
    first_step: Option<String>,
    waiting: bool,
    rooted: bool,
    done_recent: u32,
    due_recent: u32,
    struggle: Option<Struggle>,
}

fn info(row: &Row, logs: &Logs, today: NaiveDate) -> RoutineInfo {
    let (done_recent, due_recent) = tally(row, logs, today, WINDOW, today);
    RoutineInfo {
        id: row.id,
        text: row.text.clone(),
        moment: row.moment.clone(),
        days: row.days,
        at_min: row.at_min,
        first_step: row.first_step.clone(),
        waiting: row.waiting,
        rooted: row.rooted,
        done_recent,
        due_recent,
        struggle: if row.active() { struggle(row, logs, today) } else { None },
    }
}

/// A routine item that's due today, and what happened with it.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayItem {
    pub id: i64,
    pub text: String,
    pub moment: String,
    pub at_min: Option<u32>,
    first_step: Option<String>,
    /// "feito" or "hoje_nao"; none while still to do.
    pub status: Option<String>,
    at: Option<u64>,
    elapsed_ms: Option<u64>,
}

fn today_items(rows: &[Row], logs: &Logs, today: NaiveDate) -> Vec<TodayItem> {
    let day = ymd(today);
    let mut items: Vec<TodayItem> = rows
        .iter()
        .filter(|r| r.active() && r.due(today))
        .map(|r| {
            let log = logs.get(&(r.id, day.clone()));
            TodayItem {
                id: r.id,
                text: r.text.clone(),
                moment: r.moment.clone(),
                at_min: r.at_min,
                first_step: r.first_step.clone(),
                status: log.map(|l| l.status.clone()),
                at: log.map(|l| l.at),
                elapsed_ms: log.and_then(|l| l.elapsed_ms),
            }
        })
        .collect();
    items.sort_by_key(|i| (moment_order(&i.moment), i.at_min.unwrap_or(u32::MAX)));
    items
}

/// Routine items still to do today, for the reminders.
pub fn pending_today(db: &Db) -> Vec<TodayItem> {
    let t = today();
    today_items(&db.routine_rows(), &db.routine_logs(t), t).into_iter().filter(|i| i.status.is_none()).collect()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanView {
    today: String,
    moment: &'static str,
    starts: [u32; 3],
    reminders: bool,
    review: String,
    routine_today: Vec<TodayItem>,
    tasks: Vec<PlanItem>,
    routine: Vec<RoutineInfo>,
    slots: Slots,
}

pub fn plan_view(db: &Db) -> PlanView {
    let t = today();
    let mut rows = db.routine_rows();
    let logs = db.routine_logs(shift(t, -90));
    refresh_roots(db, &mut rows, &logs, t);
    let s = starts(db);
    let mut routine: Vec<RoutineInfo> =
        rows.iter().filter(|r| r.removed.is_none()).map(|r| info(r, &logs, t)).collect();
    routine.sort_by_key(|r| (moment_order(&r.moment), r.at_min.unwrap_or(u32::MAX)));
    PlanView {
        today: ymd(t),
        moment: moment_at(minutes_now(), s),
        starts: s,
        reminders: reminders_on(db),
        review: format!("domingo às {}", hour_label(REVIEW_MIN)),
        routine_today: today_items(&rows, &logs, t),
        tasks: db.open_plan(),
        slots: Slots::of(db, &rows),
        routine,
    }
}

/// The routine suggestion under "O que vamos fazer agora?".
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Suggest {
    moment: &'static str,
    items: Vec<TodayItem>,
    more: usize,
    /// Everything this part of the day was marked, and something got done.
    moment_done: bool,
}

fn suggest_for(db: &Db, moment: &'static str, running: Option<i64>) -> Suggest {
    let t = today();
    let all = today_items(&db.routine_rows(), &db.routine_logs(t), t);
    let here: Vec<&TodayItem> = all.iter().filter(|i| i.moment == moment).collect();
    let moment_done =
        !here.is_empty() && here.iter().all(|i| i.status.is_some()) && here.iter().any(|i| i.status.as_deref() == Some("feito"));
    let mut open: Vec<TodayItem> = all
        .iter()
        .filter(|i| i.status.is_none() && Some(i.id) != running && (i.moment == moment || i.moment == "qualquer"))
        .cloned()
        .collect();
    open.sort_by_key(|i| (i.moment == "qualquer", i.at_min.unwrap_or(u32::MAX)));
    let more = open.len().saturating_sub(SUGGEST_MAX);
    open.truncate(SUGGEST_MAX);
    Suggest { moment, items: open, more, moment_done }
}

#[derive(Clone, Copy, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Numbers {
    tasks: u32,
    focus_ms: u64,
    steps: u32,
    postponed: u32,
}

/// Compared with the week before, by time focused.
fn trend(this: &Numbers, prev: &Numbers, first: bool) -> &'static str {
    if first {
        return "primeira";
    }
    let (a, b) = (this.focus_ms as f64, prev.focus_ms as f64);
    if a > b * 1.1 && a - b > 10.0 * 60_000.0 {
        "subiu"
    } else if a < b * 0.9 && b - a > 10.0 * 60_000.0 {
        "desceu"
    } else {
        "igual"
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdjustData {
    item: RoutineInfo,
    /// "skips" (third "Hoje não" in a row), "struggle" (mostly not happening) or "manual".
    reason: &'static str,
    missed: u32,
    of: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WeekRow {
    id: i64,
    text: String,
    /// One per day, Monday first: feito | hoje_nao | nao | fora | depois.
    cells: Vec<&'static str>,
    done: u32,
    due: u32,
    prev_done: u32,
    prev_due: u32,
    rooted: bool,
    struggling: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WeekView {
    start: String,
    days: Vec<String>,
    today: String,
    items: Vec<WeekRow>,
    this: Numbers,
    prev: Numbers,
    trend: &'static str,
    /// For the review: the item that most needs a conversation.
    adjust: Option<AdjustData>,
}

fn week(db: &Db, start: NaiveDate) -> WeekView {
    let t = today();
    let end = shift(start, 7);
    let prev_start = shift(start, -7);
    let rows = db.routine_rows();
    let logs = db.routine_logs(shift(prev_start, -90));
    let in_week = |r: &Row| !r.waiting && r.created < end && r.removed.is_none_or(|x| x > start);
    let mut items: Vec<WeekRow> = rows
        .iter()
        .filter(|r| in_week(r))
        .map(|r| {
            let cells = (0..7)
                .map(|i| {
                    let d = shift(start, i);
                    let log = logs.get(&(r.id, ymd(d)));
                    match log {
                        Some(l) if l.done() => "feito",
                        Some(_) => "hoje_nao",
                        None if !r.due(d) => "fora",
                        None if d >= t => "depois",
                        None => "nao",
                    }
                })
                .collect();
            let last = shift(end, -1).min(t);
            let (done, due) = tally(r, &logs, last, (last - start).num_days() + 1, t);
            let (prev_done, prev_due) = tally(r, &logs, shift(start, -1), 7, t);
            WeekRow {
                id: r.id,
                text: r.text.clone(),
                cells,
                done,
                due,
                prev_done,
                prev_due,
                rooted: r.rooted,
                struggling: r.active() && struggle(r, &logs, t).is_some(),
            }
        })
        .collect();
    items.sort_by_key(|w| {
        let r = rows.iter().find(|r| r.id == w.id);
        r.map_or(usize::MAX, |r| moment_order(&r.moment))
    });
    let this = db.week_numbers(start, end);
    let prev = db.week_numbers(prev_start, start);
    let first = !db.used_before(start);
    // The one doing worst, for the review's single question.
    let adjust = rows
        .iter()
        .filter(|r| r.active())
        .filter_map(|r| struggle(r, &logs, t).map(|s| (r, s)))
        .max_by_key(|(_, s)| s.missed)
        .map(|(r, s)| AdjustData { item: info(r, &logs, t), reason: "struggle", missed: s.missed, of: s.of });
    WeekView {
        start: ymd(start),
        days: (0..7).map(|i| ymd(shift(start, i))).collect(),
        today: ymd(t),
        items,
        trend: trend(&this, &prev, first),
        this,
        prev,
        adjust,
    }
}

/// The week to look back on, when the review is due and not yet seen: Sunday from 20:00 it's
/// this week; Monday and Tuesday, the one that just ended.
pub fn review_due(db: &Db) -> Option<NaiveDate> {
    let t = today();
    let ws = match t.weekday() {
        Weekday::Sun if minutes_now() >= REVIEW_MIN => week_start(t),
        Weekday::Mon | Weekday::Tue => shift(week_start(t), -7),
        _ => return None,
    };
    if db.setting("review_week").as_deref() == Some(ymd(ws).as_str()) {
        return None;
    }
    let anything = db.week_numbers(ws, shift(ws, 7)).tasks > 0 || db.routine_rows().iter().any(Row::active);
    anything.then_some(ws)
}

/// From the menu: the latest week that has ended (or this one, on Sunday).
fn latest_week() -> NaiveDate {
    let t = today();
    if t.weekday() == Weekday::Sun { week_start(t) } else { shift(week_start(t), -7) }
}

// ---------- tasks that end ----------

/// A finished task marks its routine item done: the one it was started from, or one due today
/// with the same name.
pub fn after_finish(db: &Db, task: &Task) {
    let t = today();
    let rows = db.routine_rows();
    let logs = db.routine_logs(t);
    let day = ymd(t);
    let id = task.routine_id.or_else(|| {
        let name = normalize(&task.title);
        rows.iter()
            .find(|r| r.active() && r.due(t) && !logs.contains_key(&(r.id, day.clone())) && normalize(&r.text) == name)
            .map(|r| r.id)
    });
    if let Some(id) = id {
        db.log_routine(id, &day, "feito", Some(task.session_id));
        db.event(Some(task.session_id), "rotina_feita", Some(&task.title));
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Seed {
    title: String,
    days: usize,
    first_step: Option<String>,
}

/// The same task finished on 3 different days in two weeks, and not in the routine yet.
fn seed(db: &Db, session_id: i64, title: &str, rows: &[Row]) -> Option<Seed> {
    let name = normalize(title);
    if name.is_empty() || rows.iter().any(|r| r.removed.is_none() && normalize(&r.text) == name) {
        return None;
    }
    let snoozed = db.setting(&format!("seed_no:{name}")).and_then(|ms| ms.parse::<u64>().ok());
    if snoozed.is_some_and(|ms| now_ms().saturating_sub(ms) < SEED_SNOOZE_MS) {
        return None;
    }
    let since = start_ms(shift(today(), -(WINDOW - 1)));
    let c = db.conn();
    let mut stmt =
        warn(c.prepare("SELECT title, ended_at FROM sessions WHERE outcome = 'concluida' AND ended_at >= ?1"))?;
    let ended: Vec<(String, i64)> = warn(stmt.query_map([since as i64], |r| Ok((r.get(0)?, r.get(1)?))))?
        .filter_map(Result::ok)
        .collect();
    let mut days: Vec<NaiveDate> =
        ended.iter().filter(|(t, _)| normalize(t) == name).map(|(_, at)| date_of(*at as u64)).collect();
    days.sort();
    days.dedup();
    if days.len() < SEED_DAYS {
        return None;
    }
    let first_step = warn(
        c.query_row(
            "SELECT text FROM steps WHERE session_id = ?1 AND kind = 'normal' ORDER BY started_at LIMIT 1",
            [session_id],
            |r| r.get(0),
        )
        .optional(),
    )
    .flatten();
    Some(Seed { title: title.to_string(), days: days.len(), first_step })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rooted {
    text: String,
    done: u32,
    of: u32,
}

/// What the "Feito" screen may add, in order: a reminder that waited for the task, a routine
/// suggestion, or an item that just took root.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DoneExtras {
    reminder: Option<Suggest>,
    seed: Option<Seed>,
    rooted: Option<Rooted>,
}

// ---------- commands ----------

fn clean(s: String) -> Option<String> {
    let s = s.trim().to_string();
    (!s.is_empty()).then_some(s)
}

fn session_of(st: &AppState) -> Option<i64> {
    st.0.lock().unwrap().task.as_ref().map(|t| t.session_id)
}

/// After a change: save, and tell every window.
fn refresh(app: &AppHandle) {
    let st = app.state::<AppState>();
    let core = st.0.lock().unwrap();
    commit(app, &core, &app.state::<Db>());
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntentCheck {
    today: String,
    review: bool,
    /// Tasks whose day passed, asked about once a day.
    leftovers: Vec<PlanItem>,
}

/// What comes before "O que vamos fazer agora?" when the box opens with nothing running.
#[tauri::command]
pub fn intent_check(st: State<AppState>, db: State<Db>) -> IntentCheck {
    let day = ymd(today());
    if st.0.lock().unwrap().task.is_some() {
        return IntentCheck { today: day, review: false, leftovers: Vec::new() };
    }
    let mut leftovers = Vec::new();
    if db.setting("leftover_day").as_deref() != Some(day.as_str()) {
        leftovers = db.open_plan().into_iter().filter(|p| p.day < day).collect();
        if !leftovers.is_empty() {
            db.set_setting("leftover_day", &day);
        }
    }
    IntentCheck { review: review_due(&db).is_some(), today: day, leftovers }
}

#[tauri::command]
pub fn routine_suggest(st: State<AppState>, db: State<Db>) -> Suggest {
    let running = st.0.lock().unwrap().task.as_ref().and_then(|t| t.routine_id);
    suggest_for(&db, moment_at(minutes_now(), starts(&db)), running)
}

/// Everything the Hoje and Rotina tabs show, also used by the box for slots.
#[tauri::command]
pub fn routine_state(db: State<Db>) -> PlanView {
    plan_view(&db)
}

#[tauri::command]
pub fn week_view(db: State<Db>, offset: i64) -> WeekView {
    week(&db, shift(week_start(today()), offset.min(0) * 7))
}

/// Opens the weekly review in the box (from the menu, or after the Sunday reminder).
pub fn open_review(app: &AppHandle) {
    let st = app.state::<AppState>();
    let view = state_view(&st.0.lock().unwrap(), &app.state::<Db>());
    open_box_extra(app, "review", view, BoxExtra::default());
}

#[tauri::command]
pub fn review_data(db: State<Db>) -> WeekView {
    let ws = review_due(&db).unwrap_or_else(latest_week);
    db.set_setting("review_week", &ymd(ws));
    db.event(None, "revisao_semana", Some(&ymd(ws)));
    week(&db, ws)
}

/// "Já fiz" or "Hoje não" on a routine item. The third "Hoje não" in a row asks about adjusting.
#[tauri::command]
pub fn routine_mark(app: AppHandle, st: State<AppState>, db: State<Db>, id: i64, status: String) {
    if !matches!(status.as_str(), "feito" | "hoje_nao") {
        return;
    }
    let Some(row) = db.routine_row(id) else { return };
    db.log_routine(id, &ymd(today()), &status, None);
    let kind = if status == "feito" { "rotina_ja_fiz" } else { "rotina_hoje_nao" };
    db.event(session_of(&st), kind, Some(&row.text));
    refresh(&app);
    let skips = db.skips_in_a_row(id);
    if status == "hoje_nao" && skips > 0 && skips % SKIPS_IN_A_ROW == 0 {
        let t = today();
        let data = AdjustData { item: info(&row, &db.routine_logs(shift(t, -90)), t), reason: "skips", missed: skips, of: skips };
        open_adjust(&app, &st, &db, "adjust", data);
    }
}

#[tauri::command]
pub fn routine_unmark(app: AppHandle, db: State<Db>, id: i64) {
    warn(db.conn().execute("DELETE FROM routine_log WHERE routine_id = ?1 AND day = ?2", params![id, ymd(today())]));
    refresh(&app);
}

/// "Começar" on a routine item: the box starts it, with its usual first step ready.
#[tauri::command]
pub fn start_routine(app: AppHandle, st: State<AppState>, db: State<Db>, id: i64) {
    let Some(row) = db.routine_row(id) else { return };
    let core = st.0.lock().unwrap();
    let mode = if core.task.is_some() { "routineSwitch" } else { "routine" };
    let view = state_view(&core, &db);
    drop(core);
    let extra = BoxExtra { title: Some(row.text), routine_id: Some(id), step: row.first_step, ..Default::default() };
    open_box_extra(&app, mode, view, extra);
}

fn valid(moment: &str, days: i64, at_min: Option<u32>) -> Res {
    if !MOMENTS.contains(&moment) {
        return Err("Momento inválido.".into());
    }
    if !(1..=127).contains(&days) {
        return Err("Escolha pelo menos um dia.".into());
    }
    if at_min.is_some_and(|m| m >= 24 * 60) {
        return Err("Horário inválido.".into());
    }
    Ok(())
}

/// Puts an item in the routine. Returns the slots left (none = no limit).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn routine_add(
    app: AppHandle,
    st: State<AppState>,
    db: State<Db>,
    text: String,
    moment: String,
    days: i64,
    at_min: Option<u32>,
    first_step: Option<String>,
    waiting: bool,
    replace_id: Option<i64>,
) -> Res<Option<usize>> {
    let text = clean(text).ok_or("Escreva o que se repete.")?;
    valid(&moment, days, at_min)?;
    if let Some(old) = replace_id.and_then(|id| db.routine_row(id)) {
        warn(db.conn().execute("UPDATE routine SET removed_at = ?1 WHERE id = ?2", params![now_ms() as i64, old.id]));
        db.event(session_of(&st), "rotina_trocada", Some(&old.text));
    }
    let slots = Slots::of(&db, &db.routine_rows());
    if !waiting && slots.full() {
        return Err("Sem vaga.".into());
    }
    warn(db.conn().execute(
        "INSERT INTO routine (text, moment, days, at_min, first_step, waiting, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![text, moment, days, at_min, first_step.and_then(clean), waiting, now_ms() as i64],
    ));
    db.event(session_of(&st), if waiting { "rotina_esperando_vaga" } else { "rotina_adicionada" }, Some(&text));
    refresh(&app);
    Ok(if waiting { slots.left() } else { slots.left().map(|l| l.saturating_sub(1)) })
}

/// Edits an item; history stays with it.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn routine_update(
    app: AppHandle,
    st: State<AppState>,
    db: State<Db>,
    id: i64,
    text: String,
    moment: String,
    days: i64,
    at_min: Option<u32>,
    first_step: Option<String>,
    reason: Option<String>,
) -> Res {
    let text = clean(text).ok_or("Escreva o que se repete.")?;
    valid(&moment, days, at_min)?;
    warn(db.conn().execute(
        "UPDATE routine SET text = ?1, moment = ?2, days = ?3, at_min = ?4, first_step = ?5 WHERE id = ?6",
        params![text, moment, days, at_min, first_step.and_then(clean), id],
    ));
    db.event(session_of(&st), reason.as_deref().unwrap_or("rotina_editada"), Some(&text));
    refresh(&app);
    Ok(())
}

#[tauri::command]
pub fn routine_remove(app: AppHandle, st: State<AppState>, db: State<Db>, id: i64) {
    let Some(row) = db.routine_row(id) else { return };
    warn(db.conn().execute("UPDATE routine SET removed_at = ?1 WHERE id = ?2", params![now_ms() as i64, id]));
    db.event(session_of(&st), "rotina_tirada", Some(&row.text));
    refresh(&app);
}

/// "Esperando vaga" → in the routine, now that there's room. Its history starts today.
#[tauri::command]
pub fn routine_activate(app: AppHandle, db: State<Db>, id: i64) -> Res {
    if Slots::of(&db, &db.routine_rows()).full() {
        return Err("Sem vaga.".into());
    }
    warn(db.conn().execute(
        "UPDATE routine SET waiting = 0, created_at = ?1 WHERE id = ?2 AND waiting = 1",
        params![now_ms() as i64, id],
    ));
    refresh(&app);
    Ok(())
}

/// "Sem limite: sou monge da disciplina".
#[tauri::command]
pub fn slots_unlimited(app: AppHandle, db: State<Db>) {
    db.set_setting("slots", "livre");
    db.event(None, "rotina_sem_limite", None);
    refresh(&app);
}

#[tauri::command]
pub fn routine_settings(app: AppHandle, db: State<Db>, starts: Option<[u32; 3]>, reminders: Option<bool>) -> Res {
    if let Some([a, b, c]) = starts {
        if !(a < b && b < c && c < 24 * 60) {
            return Err("Os horários precisam estar em ordem.".into());
        }
        db.set_setting("moment_starts", &format!("{a},{b},{c}"));
    }
    if let Some(on) = reminders {
        set_reminders(&app, on);
    }
    refresh(&app);
    Ok(())
}

/// Shared with the menu's check item, so both always agree.
pub fn set_reminders(app: &AppHandle, on: bool) {
    app.state::<Db>().set_setting("reminders", if on { "on" } else { "off" });
    if let Some(check) = app.try_state::<RemindersCheck>() {
        let _ = check.0.set_checked(on);
    }
}

/// "+ Pôr na rotina" in the Rotina tab: the questions happen in the box.
#[tauri::command]
pub fn routine_wizard(app: AppHandle, st: State<AppState>, db: State<Db>) {
    let view = state_view(&st.0.lock().unwrap(), &db);
    open_box_extra(&app, "routineNew", view, BoxExtra::default());
}

fn open_adjust(app: &AppHandle, st: &AppState, db: &Db, mode: &str, data: AdjustData) {
    let view = state_view(&st.0.lock().unwrap(), db);
    let data = serde_json::to_value(data).ok();
    open_box_extra(app, mode, view, BoxExtra { data, ..Default::default() });
}

/// "Ajustar" or "Tirar" in the Rotina tab.
#[tauri::command]
pub fn routine_adjust(app: AppHandle, st: State<AppState>, db: State<Db>, id: i64, remove: bool) {
    let Some(row) = db.routine_row(id) else { return };
    let t = today();
    let logs = db.routine_logs(shift(t, -90));
    let s = struggle(&row, &logs, t);
    let data = AdjustData {
        item: info(&row, &logs, t),
        reason: if s.is_some() { "struggle" } else { "manual" },
        missed: s.map_or(0, |s| s.missed),
        of: s.map_or(0, |s| s.of),
    };
    open_adjust(&app, &st, &db, if remove { "adjRemove" } else { "adjust" }, data);
}

#[tauri::command]
pub fn done_extras(db: State<Db>, deferred: State<Deferred>, session_id: i64, title: String) -> DoneExtras {
    let t = today();
    let mut extras = DoneExtras::default();
    if let Some((day, moment)) = deferred.0.lock().unwrap().take() {
        let back = suggest_for(&db, moment, None);
        if day == ymd(t) && !back.items.is_empty() {
            extras.reminder = Some(back);
        }
    }
    let mut rows = db.routine_rows();
    let logs = db.routine_logs(shift(t, -90));
    refresh_roots(&db, &mut rows, &logs, t);
    if let Some(row) = root_news(&db).and_then(|id| rows.iter().find(|r| r.id == id && r.active())) {
        let (done, of) = tally(row, &logs, t, WINDOW, t);
        extras.rooted = Some(Rooted { text: row.text.clone(), done, of });
    }
    extras.seed = seed(&db, session_id, &title, &rows);
    extras
}

/// The "Feito" screen showed the celebration: no need to show it again.
#[tauri::command]
pub fn root_seen(db: State<Db>) {
    db.set_setting(ROOT_NEWS, "");
}

/// "Ainda não": no more asking about this task for a month.
#[tauri::command]
pub fn seed_later(db: State<Db>, title: String) {
    db.set_setting(&format!("seed_no:{}", normalize(&title)), &now_ms().to_string());
    db.event(None, "semente_ainda_nao", Some(&title));
}

/// Moves a task to another day. Later than planned counts as putting it off.
#[tauri::command]
pub fn plan_to_day(app: AppHandle, st: State<AppState>, db: State<Db>, id: i64, day: String) -> Res {
    let d = parse_ymd(&day).ok_or("Dia inválido.")?;
    if d < today() {
        return Err("Esse dia já passou.".into());
    }
    let text = db.plan_text(id);
    if db.set_plan_day(id, &day) {
        db.event(session_of(&st), "tarefa_adiada", text.as_deref());
    }
    refresh(&app);
    Ok(())
}

/// "É grande demais": the task keeps the first step it should start with.
#[tauri::command]
pub fn plan_first_step(app: AppHandle, db: State<Db>, id: i64, step: String) -> Res {
    let step = clean(step).ok_or("Escreva o passo.")?;
    db.set_plan_first_step(id, &step);
    refresh(&app);
    Ok(())
}

/// The third time a task is put off, the overview hands the decision to the box.
#[tauri::command]
pub fn plan_conversation(app: AppHandle, st: State<AppState>, db: State<Db>, id: i64) {
    let Some(item) = db.plan_item(id) else { return };
    let view = state_view(&st.0.lock().unwrap(), &db);
    let data = serde_json::to_value(item).ok();
    open_box_extra(&app, "stuck", view, BoxExtra { data, ..Default::default() });
}

/// "Já fiz" on a task: done, no timer.
#[tauri::command]
pub fn plan_done(app: AppHandle, st: State<AppState>, db: State<Db>, id: i64) {
    let text = db.plan_text(id);
    db.resolve_plan(id, "feito");
    db.event(session_of(&st), "plano_feito", text.as_deref());
    refresh(&app);
}

/// "Soltar" a task whose day passed.
#[tauri::command]
pub fn plan_drop(app: AppHandle, st: State<AppState>, db: State<Db>, id: i64) {
    let text = db.plan_text(id);
    db.resolve_plan(id, "soltou");
    db.event(session_of(&st), "plano_soltou", text.as_deref());
    refresh(&app);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> NaiveDate {
        parse_ymd(s).unwrap()
    }

    fn row(days: i64, created: &str) -> Row {
        Row {
            id: 1,
            text: "Ler".into(),
            moment: "noite".into(),
            days,
            at_min: None,
            first_step: None,
            waiting: false,
            rooted: false,
            created: d(created),
            removed: None,
        }
    }

    /// Marks the last `n` days before `today` (not today), oldest first: true = feito, false = hoje não.
    fn logs(today: NaiveDate, marks: &[bool]) -> Logs {
        let n = marks.len() as i64;
        marks
            .iter()
            .enumerate()
            .map(|(i, &done)| {
                let day = shift(today, -(n - i as i64));
                let status = if done { "feito" } else { "hoje_nao" };
                ((1, ymd(day)), Log { status: status.into(), at: 0, elapsed_ms: None })
            })
            .collect()
    }

    #[test]
    fn labels_and_names() {
        assert_eq!(hour_label(480), "8h");
        assert_eq!(hour_label(510), "8h30");
        assert_eq!(hour_label(21 * 60 + 5), "21h05");
        assert_eq!(normalize("  Estudar   AÉ "), "estudar ae");
        assert_eq!(normalize("Ligar pro Banco"), normalize("ligar  pro banco"));
    }

    #[test]
    fn weeks_and_weekdays() {
        // 2026-12-17 is a Thursday.
        assert_eq!(week_start(d("2026-12-17")), d("2026-12-14"));
        assert_eq!(week_start(d("2026-12-20")), d("2026-12-14"));
        assert_eq!(week_start(d("2026-12-21")), d("2026-12-21"));
        assert_eq!(weekday_bit(d("2026-12-20")), 1); // domingo
        assert_eq!(weekday_bit(d("2026-12-19")), 64); // sábado
        assert_eq!(shift(d("2026-12-31"), 1), d("2027-01-01"));
        assert_eq!(shift(d("2027-01-01"), -1), d("2026-12-31"));
    }

    #[test]
    fn moments() {
        let s = DEFAULT_STARTS;
        assert_eq!(moment_at(3 * 60, s), "manha");
        assert_eq!(moment_at(12 * 60 + 59, s), "manha");
        assert_eq!(moment_at(13 * 60, s), "tarde");
        assert_eq!(moment_at(19 * 60, s), "noite");
    }

    #[test]
    fn today_counts_only_once_marked() {
        let today = d("2026-12-17");
        let r = row(127, "2026-11-01");
        let l = logs(today, &[true, true, true]);
        // The 14 days include today, which waits for a mark; unmarked past days are misses.
        assert_eq!(tally(&r, &l, today, 14, today), (3, 13));
        let mut marked = l;
        marked.insert((1, ymd(today)), Log { status: "feito".into(), at: 0, elapsed_ms: None });
        assert_eq!(tally(&r, &marked, today, 14, today), (4, 14));
    }

    #[test]
    fn roots_after_two_good_weeks() {
        let today = d("2026-12-17");
        let r = row(127, "2026-11-20");
        // 11 of 14 = 79%
        let good = logs(today, &[true, true, false, true, true, true, false, true, true, true, false, true, true, true]);
        assert!(takes_root(&r, &good, today));
        // 9 of 14 = 64%
        let meh = logs(today, &[true, false, true, false, true, true, false, true, false, true, true, false, true, true]);
        assert!(!takes_root(&r, &meh, today));
    }

    #[test]
    fn too_young_to_root() {
        let today = d("2026-12-17");
        let r = row(127, "2026-12-10");
        let l = logs(today, &[true; 7]);
        assert!(!takes_root(&r, &l, today));
    }

    #[test]
    fn days_not_due_dont_count() {
        let today = d("2026-12-17");
        // Weekdays only, created long ago, every weekday done: weekends are not misses.
        let r = row(62, "2026-11-01");
        let all: Logs = (1..=14)
            .map(|i| shift(today, -i))
            .filter(|day| r.due(*day))
            .map(|day| ((1, ymd(day)), Log { status: "feito".into(), at: 0, elapsed_ms: None }))
            .collect();
        assert_eq!(tally(&r, &all, today, 14, today), (9, 9)); // 9 weekdays in the 13 days before today
        assert!(takes_root(&r, &all, today));
    }

    #[test]
    fn struggling_is_four_of_five() {
        let today = d("2026-12-17");
        let r = row(127, "2026-11-01");
        let bad = logs(today, &[true, false, false, true, false, false, false]);
        let s = struggle(&r, &bad, today).expect("should struggle");
        assert_eq!((s.missed, s.of), (4, 5));
        let ok = logs(today, &[false, false, false, true, true, false, false]);
        assert!(struggle(&r, &ok, today).is_none());
        // A day with no mark at all is a miss too.
        let silent = logs(today, &[]);
        assert!(struggle(&r, &silent, today).is_some());
        // Too new to judge.
        let new = row(127, "2026-12-15");
        assert!(struggle(&new, &silent, today).is_none());
    }

    #[test]
    fn rooting_waits_to_be_celebrated() {
        let db = Db::open(std::path::Path::new(":memory:")).unwrap();
        let today = d("2026-12-17");
        db.conn()
            .execute(
                "INSERT INTO routine (id, text, moment, days, created_at) VALUES (1, 'Ler', 'noite', 127, ?1)",
                [start_ms(d("2026-11-20")) as i64],
            )
            .unwrap();
        let l = logs(today, &[true; 14]);
        let mut rows = db.routine_rows();
        // The overview sees it first…
        refresh_roots(&db, &mut rows, &l, today);
        assert!(rows[0].rooted);
        // …and the news is still there for the "Feito" screen, once.
        let mut again = db.routine_rows();
        refresh_roots(&db, &mut again, &l, today);
        assert_eq!(root_news(&db), Some(1));
        assert_eq!(db.setting(ROOT_NEWS).unwrap().matches(':').count(), 1);
        db.set_setting(ROOT_NEWS, "");
        assert_eq!(root_news(&db), None);
    }

    #[test]
    fn trend_needs_a_real_change() {
        let n = |min: u64| Numbers { tasks: 0, focus_ms: min * 60_000, steps: 0, postponed: 0 };
        assert_eq!(trend(&n(100), &n(0), true), "primeira");
        assert_eq!(trend(&n(200), &n(100), false), "subiu");
        assert_eq!(trend(&n(105), &n(100), false), "igual");
        assert_eq!(trend(&n(14), &n(5), false), "igual"); // +9 min is noise
        assert_eq!(trend(&n(50), &n(100), false), "desceu");
    }
}
