//! Routine reminders, as system notifications: when manhã, tarde or noite starts (only if
//! something from it is still to do), at the time set on an item, and Sunday evening for the
//! weekly review. Mid-task, the part-of-day one doesn't interrupt: it waits and shows on the
//! "Feito" screen instead. The one with a set time arrives anyway; that's what the time is for.
//! A task that was put off never becomes a reminder.

use std::sync::Mutex;
use std::{thread, time::Duration};

use tauri::menu::CheckMenuItem;
use tauri::{AppHandle, Manager, Wry};
use tauri_plugin_notification::NotificationExt;

use crate::commands::AppState;
use crate::db::Db;
use crate::routine::{self, hour_label, minutes_now, ymd};

/// A part-of-day reminder that came mid-task: (day, moment).
#[derive(Default)]
pub struct Deferred(pub Mutex<Option<(String, &'static str)>>);

/// The menu's "Lembretes da rotina", kept in step with the switch in the Rotina tab.
pub struct RemindersCheck(pub CheckMenuItem<Wry>);

const EVERY: Duration = Duration::from_secs(30);
/// A reminder for a set time still goes out up to this long after it, if the app was closed.
const LATE_MIN: u32 = 60;

#[cfg(target_os = "macos")]
const OPEN_KEYS: &str = "⌥ Espaço";
#[cfg(not(target_os = "macos"))]
const OPEN_KEYS: &str = "Ctrl Espaço";

const GREETING: [(&str, &str); 3] =
    [("manha", "Bom dia. Da rotina:"), ("tarde", "Boa tarde. Da rotina:"), ("noite", "Boa noite. Da rotina:")];

pub fn start(app: AppHandle) {
    thread::spawn(move || {
        // Let the launch settle first.
        thread::sleep(Duration::from_secs(20));
        loop {
            tick(&app);
            thread::sleep(EVERY);
        }
    });
}

/// Which reminders already went out today, kept on disk so a restart doesn't repeat them.
struct Sent {
    day: String,
    keys: Vec<String>,
    changed: bool,
}

impl Sent {
    fn load(db: &Db, day: &str) -> Self {
        let keys = db
            .setting("notified")
            .and_then(|s| s.split_once('|').filter(|(d, _)| *d == day).map(|(_, k)| k.to_string()))
            .map(|k| k.split(',').filter(|k| !k.is_empty()).map(str::to_string).collect())
            .unwrap_or_default();
        Sent { day: day.to_string(), keys, changed: false }
    }

    /// True the first time only.
    fn first(&mut self, key: &str) -> bool {
        if self.keys.iter().any(|k| k == key) {
            return false;
        }
        self.keys.push(key.to_string());
        self.changed = true;
        true
    }

    fn save(&self, db: &Db) {
        if self.changed {
            db.set_setting("notified", &format!("{}|{}", self.day, self.keys.join(",")));
        }
    }
}

fn notify(app: &AppHandle, title: &str, body: &str) {
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        eprintln!("[lembretes] não mostrou: {e}");
    }
}

fn tick(app: &AppHandle) {
    let db = app.state::<Db>();
    if !routine::reminders_on(&db) {
        return;
    }
    let day = ymd(routine::today());
    let now = minutes_now();
    let mut sent = Sent::load(&db, &day);
    let running = {
        let st = app.state::<AppState>();
        let core = st.0.lock().unwrap();
        core.task.as_ref().map(|t| t.routine_id)
    };
    let pending: Vec<_> =
        routine::pending_today(&db).into_iter().filter(|i| running.flatten() != Some(i.id)).collect();
    let starts = routine::starts(&db);

    for (i, (moment, greeting)) in GREETING.iter().enumerate() {
        let end = starts.get(i + 1).copied().unwrap_or(24 * 60);
        if now < starts[i] || now >= end || !sent.first(moment) {
            continue;
        }
        // An item with a set time gets its own reminder; it joins this one only once that has passed.
        let items: Vec<_> = pending
            .iter()
            .filter(|p| p.moment == *moment && p.at_min.is_none_or(|at| now >= at + LATE_MIN))
            .collect();
        let Some(first) = items.first() else { continue };
        if running.is_some() {
            *app.state::<Deferred>().0.lock().unwrap() = Some((day.clone(), moment));
            continue;
        }
        let body = match items.len() {
            1 => format!("{}. {OPEN_KEYS} começa.", first.text),
            n => format!("{} e mais {}. {OPEN_KEYS} começa.", first.text, n - 1),
        };
        notify(app, greeting, &body);
    }

    for item in &pending {
        let Some(at) = item.at_min else { continue };
        if now >= at && now < at + LATE_MIN && sent.first(&format!("r{}", item.id)) {
            let title = format!("~{} · {}", hour_label(at), item.text);
            notify(app, &title, &format!("Chegou a hora combinada. {OPEN_KEYS} começa."));
        }
    }
    sent.save(&db);

    if let Some(week) = routine::review_due(&db) {
        let week = ymd(week);
        if db.setting("review_notified").as_deref() != Some(week.as_str()) {
            db.set_setting("review_notified", &week);
            notify(app, "Revisão da semana", &format!("Um minuto pra ver como foi. É um minuto mesmo. {OPEN_KEYS} abre."));
        }
    }
}
