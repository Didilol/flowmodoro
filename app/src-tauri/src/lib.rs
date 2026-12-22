mod commands;
mod db;
mod focus;
mod reminders;
mod routine;
mod sound;
mod state;
mod update;

use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicBool, Ordering};
use std::{thread, time::Duration};

use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::TrayIconBuilder;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};
use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut, ShortcutState};

use commands::{
    AppState, BarSolid, LaunchSplash, PEEK_CHOICES, Settings, TIMER_MODES, box_visible, close_box, commit, open_box,
    show_home, state_view,
};
use db::Db;
use reminders::{Deferred, RemindersCheck};
use state::{Core, Snapshot};

const BAR_W: f64 = 440.0;
// Room above the bar for the mascot; the empty part lets clicks through (see BarSolid).
const BAR_H: f64 = 140.0;
const BAR_MARGIN: f64 = 20.0;
const ENTRY_W: f64 = 560.0;
const ENTRY_H: f64 = 460.0;

#[cfg(target_os = "macos")]
const OPEN_LABEL: &str = "Abrir caixa (⌥ Espaço)";
#[cfg(not(target_os = "macos"))]
const OPEN_LABEL: &str = "Abrir caixa (Ctrl Espaço)";
#[cfg(target_os = "macos")]
const SOUND_LABEL: &str = "Sons (⌥ S)";
#[cfg(not(target_os = "macos"))]
const SOUND_LABEL: &str = "Sons (Ctrl Alt S)";
#[cfg(target_os = "macos")]
const HOME_LABEL: &str = "Visão geral (⌥ H)";
#[cfg(not(target_os = "macos"))]
const HOME_LABEL: &str = "Visão geral (Ctrl Alt H)";

fn place_bar(bar: &WebviewWindow) {
    let Ok(Some(monitor)) = bar.primary_monitor() else { return };
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    let x = area.position.x + area.size.width as i32 - ((BAR_W + BAR_MARGIN) * scale) as i32;
    let y = area.position.y + area.size.height as i32 - ((BAR_H + BAR_MARGIN) * scale) as i32;
    let _ = bar.set_position(PhysicalPosition::new(x, y));
}

pub(crate) fn save_now(app: &AppHandle) {
    let core = app.state::<AppState>();
    let core = core.0.lock().unwrap();
    app.state::<Db>().save_snapshot(&Snapshot::of(&core));
}

/// ⌥ Space: opens the box when idle, closes it when open, nudges the bar mid-task.
fn on_open_shortcut(app: &AppHandle) {
    if box_visible(app) {
        close_box(app);
        return;
    }
    let st = app.state::<AppState>();
    let core = st.0.lock().unwrap();
    if core.task.is_some() {
        drop(core);
        let _ = app.emit_to("bar", "nudge", ());
        return;
    }
    let view = state_view(&core, &app.state::<Db>());
    drop(core);
    open_box(app, "intent", view);
}

/// The app's icon clicked while it's already running (Dock, Finder, Start menu): answer at
/// once, like the shortcut, without the launch animation and without closing an open box.
fn on_reopen(app: &AppHandle) {
    if app.state::<LaunchSplash>().0.load(Ordering::Relaxed) {
        return; // still launching: the splash is about to show
    }
    if box_visible(app) {
        if let Some(w) = app.get_webview_window("entry") {
            focus::activate_self();
            let _ = w.set_focus();
        }
        return;
    }
    on_open_shortcut(app);
}

/// If the box page never asks for the launch animation, show the app the plain way.
fn launch_fallback(app: AppHandle) {
    thread::spawn(move || {
        thread::sleep(Duration::from_secs(5));
        if app.state::<LaunchSplash>().0.swap(false, Ordering::Relaxed) {
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || {
                let st = handle.state::<AppState>();
                let core = st.0.lock().unwrap();
                commit(&handle, &core, &handle.state::<Db>());
                if core.task.is_none() {
                    let view = state_view(&core, &handle.state::<Db>());
                    drop(core);
                    open_box(&handle, "intent", view);
                }
            });
        }
    });
}

const HOVER_FAST_MS: u64 = 40;
const HOVER_FAR_MS: u64 = 150;
const HOVER_IDLE_MS: u64 = 600;
const HOVER_NEAR_PX: f64 = 220.0;

/// The bar never becomes the active window, and macOS only sends hover to active
/// windows. So the core watches the cursor and tells the bar where it is (in CSS px),
/// or (-1, -1) once it leaves.
fn start_hover_tracking(app: AppHandle) {
    let last: std::sync::Arc<Mutex<Option<(i32, i32)>>> = Default::default();
    let ignoring: std::sync::Arc<Mutex<bool>> = Default::default();
    // Fast only while the cursor is near the bar; next to idle otherwise.
    let delay = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(HOVER_IDLE_MS));
    thread::spawn(move || {
        loop {
            thread::sleep(Duration::from_millis(delay.load(Ordering::Relaxed)));
            let handle = app.clone();
            let last = last.clone();
            let ignoring = ignoring.clone();
            let delay = delay.clone();
            let _ = app.run_on_main_thread(move || {
                let Some(bar) = handle.get_webview_window("bar") else { return };
                let mut over_solid = false;
                delay.store(HOVER_IDLE_MS, Ordering::Relaxed);
                let inside = (|| {
                    if !bar.is_visible().ok()? {
                        return None;
                    }
                    let cursor = handle.cursor_position().ok()?;
                    let pos = bar.outer_position().ok()?;
                    let size = bar.outer_size().ok()?;
                    let scale = bar.scale_factor().ok()?;
                    let x = cursor.x - pos.x as f64;
                    let y = cursor.y - pos.y as f64;
                    let (w, h) = (size.width as f64, size.height as f64);
                    let near = scale * HOVER_NEAR_PX;
                    let close = x > -near && y > -near && x < w + near && y < h + near;
                    delay.store(if close { HOVER_FAST_MS } else { HOVER_FAR_MS }, Ordering::Relaxed);
                    let within = x >= 0.0 && y >= 0.0 && x < w && y < h;
                    let (cx, cy) = (x / scale, y / scale);
                    over_solid = within && handle.state::<BarSolid>().contains(cx, cy);
                    within.then(|| (cx as i32, cy as i32))
                })();
                // Transparent parts of the bar window let clicks through to whatever is below.
                let mut ignoring = ignoring.lock().unwrap();
                if *ignoring == over_solid {
                    *ignoring = !over_solid;
                    let _ = bar.set_ignore_cursor_events(!over_solid);
                }
                let mut last = last.lock().unwrap();
                if *last == inside {
                    return;
                }
                *last = inside;
                let (x, y) = inside.unwrap_or((-1, -1));
                let _ = handle.emit_to("bar", "pointer", (x, y));
            });
        }
    });
}

/// ⌥ H: the overview is only ever opened on purpose, and the same keys put it away.
fn on_home_shortcut(app: &AppHandle) {
    let Some(w) = app.get_webview_window("home") else { return show_home(app) };
    if w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false) {
        let _ = w.hide();
        focus::restore_frontmost();
    } else {
        show_home(app);
    }
}

fn on_task_shortcut(app: &AppHandle, mode: &str) {
    let st = app.state::<AppState>();
    let core = st.0.lock().unwrap();
    if core.task.is_none() || box_visible(app) {
        return;
    }
    let view = state_view(&core, &app.state::<Db>());
    drop(core);
    open_box(app, mode, view);
}

/// Development only, for looking at screens while the installed app holds the shortcuts:
/// FOCORA_DEV=hoje,rotina,semanas,review skips the launch card and shows each one in turn,
/// a few seconds apart.
#[cfg(debug_assertions)]
fn dev_open(app: AppHandle) {
    let Ok(list) = std::env::var("FOCORA_DEV") else { return };
    app.state::<LaunchSplash>().0.store(false, Ordering::Relaxed);
    thread::spawn(move || {
        thread::sleep(Duration::from_secs(3));
        for what in list.split(',').map(str::to_string) {
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || match what.as_str() {
                "review" => routine::open_review(&handle),
                "intent" => on_open_shortcut(&handle),
                tab => {
                    show_home(&handle);
                    if let Some(w) = handle.get_webview_window("home") {
                        let js = format!("document.querySelector('[data-tab={tab}]')?.click()");
                        let _ = w.eval(&js);
                    }
                }
            });
            thread::sleep(Duration::from_secs(4));
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // ⌥ on macOS. On Windows Alt+Space opens the window menu and Alt+letter drives app
    // menus, so Ctrl+Space and Ctrl+Alt+letter there.
    #[cfg(target_os = "macos")]
    let (open, task_mods) = (Shortcut::new(Some(Modifiers::ALT), Code::Space), Modifiers::ALT);
    #[cfg(not(target_os = "macos"))]
    let (open, task_mods) = (
        Shortcut::new(Some(Modifiers::CONTROL), Code::Space),
        Modifiers::CONTROL | Modifiers::ALT,
    );
    let lost = Shortcut::new(Some(task_mods), Code::KeyF);
    let full = Shortcut::new(Some(task_mods), Code::KeyD);
    let home = Shortcut::new(Some(task_mods), Code::KeyH);
    let sounds = Shortcut::new(Some(task_mods), Code::KeyS);
    let pause = Shortcut::new(Some(task_mods), Code::KeyP);

    let shortcuts = tauri_plugin_global_shortcut::Builder::new()
        .with_shortcuts([open, lost, full, home, sounds, pause])
        .expect("atalho global inválido")
        .with_handler(move |app, shortcut, event| {
            if event.state != ShortcutState::Pressed {
                return;
            }
            if shortcut == &open {
                on_open_shortcut(app);
            } else if shortcut == &lost {
                on_task_shortcut(app, "lost");
            } else if shortcut == &full {
                on_task_shortcut(app, "full");
            } else if shortcut == &home {
                on_home_shortcut(app);
            } else if shortcut == &sounds {
                sound::open_last(app);
            } else if shortcut == &pause {
                commands::toggle_pause(app.clone(), app.state(), app.state());
            }
        })
        .build();

    let builder = tauri::Builder::default();
    // Windows would start a second copy on top of the first; this hands the click to the
    // running one instead. (macOS never starts a second copy: it sends Reopen, below.)
    #[cfg(not(target_os = "macos"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || on_reopen(&handle));
    }));
    builder
        .plugin(shortcuts)
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            commands::get_state,
            commands::show_box,
            commands::hide_box,
            commands::start_task,
            commands::complete_step,
            commands::set_step,
            commands::log_event,
            commands::toggle_pause,
            commands::park_task,
            commands::drop_task,
            commands::finish_task,
            commands::resume_parked,
            commands::drop_parked,
            commands::add_thought,
            commands::list_thoughts,
            commands::resolve_thought,
            commands::add_ref,
            commands::refs_nudge,
            commands::hide_home_window,
            commands::overview,
            commands::add_plan,
            commands::remove_plan,
            commands::start_plan,
            commands::new_task,
            commands::thought_to_plan,
            commands::open_sounds,
            commands::set_bar_solid,
            commands::get_settings,
            commands::claim_splash,
            commands::splash_fit,
            commands::splash_done,
            routine::intent_check,
            routine::routine_suggest,
            routine::routine_state,
            routine::week_view,
            routine::review_data,
            routine::routine_mark,
            routine::routine_unmark,
            routine::start_routine,
            routine::routine_add,
            routine::routine_update,
            routine::routine_remove,
            routine::routine_activate,
            routine::slots_unlimited,
            routine::routine_settings,
            routine::routine_wizard,
            routine::routine_adjust,
            routine::done_extras,
            routine::seed_later,
            routine::root_seen,
            routine::plan_to_day,
            routine::plan_first_step,
            routine::plan_done,
            routine::plan_drop,
            routine::plan_conversation,
        ])
        .setup(|app| {
            // No Dock icon: the app lives in the bar, the tray and behind the shortcut.
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;
            let db = Db::open(&data_dir.join("flowmodoro.db"))?;
            // Reopen where we left off; the timer stayed paused while the app was closed.
            let core = db.load_snapshot().map(Snapshot::into_core).unwrap_or_else(Core::default);
            let resumed = core.task.is_some();
            if resumed {
                db.event(core.task.as_ref().map(|t| t.session_id), "app_reaberto", None);
            }
            app.manage(db);
            app.manage(AppState(Mutex::new(core)));
            app.manage(LaunchSplash(AtomicBool::new(true)));
            app.manage(BarSolid::default());
            app.manage(Deferred::default());

            let bar = WebviewWindowBuilder::new(app, "bar", WebviewUrl::App("index.html".into()))
                .title("Focora")
                .inner_size(BAR_W, BAR_H)
                .resizable(false)
                .decorations(false)
                .transparent(true)
                .shadow(false)
                .always_on_top(true)
                .visible_on_all_workspaces(true)
                .skip_taskbar(true)
                .focusable(false)
                .focused(false)
                .visible(false)
                .build()?;
            place_bar(&bar);
            focus::float_everywhere(&bar);

            let entry = WebviewWindowBuilder::new(app, "entry", WebviewUrl::App("entry.html".into()))
                .title("Focora")
                .inner_size(ENTRY_W, ENTRY_H)
                .resizable(false)
                .decorations(false)
                .transparent(true)
                .shadow(false)
                .always_on_top(true)
                .visible_on_all_workspaces(true)
                .skip_taskbar(true)
                .center()
                .visible(false)
                .build()?;
            focus::float_everywhere(&entry);

            // Like Spotlight: clicking anywhere else closes the box.
            // Only once it actually had focus, or it would vanish if macOS refuses to activate us.
            let entry_handle = entry.clone();
            let had_focus = Arc::new(AtomicBool::new(false));
            entry.on_window_event(move |event| match event {
                WindowEvent::Focused(true) => had_focus.store(true, Ordering::Relaxed),
                WindowEvent::Focused(false) => {
                    if had_focus.swap(false, Ordering::Relaxed) {
                        // On Windows the page inside the box taking focus (right after the first
                        // launch) also reports a focus loss; hide only if another window took over.
                        let (w, had_focus) = (entry_handle.clone(), had_focus.clone());
                        thread::spawn(move || {
                            thread::sleep(Duration::from_millis(150));
                            if w.is_focused().unwrap_or(false) {
                                had_focus.store(true, Ordering::Relaxed);
                            } else {
                                let _ = w.hide();
                            }
                        });
                    }
                }
                _ => {}
            });

            let open_item = MenuItem::with_id(app, "open", OPEN_LABEL, true, None::<&str>)?;
            let home_item = MenuItem::with_id(app, "home", HOME_LABEL, true, None::<&str>)?;
            // Plain links: each one opens in the browser. No check mark, so nothing looks
            // like it's playing inside the app.
            let sound_items = sound::SOUNDS
                .iter()
                .map(|(label, page)| MenuItem::with_id(app, format!("sound:{page}"), *label, true, None::<&str>))
                .collect::<tauri::Result<Vec<_>>>()?;
            let sound_home = MenuItem::with_id(app, "sound-home", "Mais sons no myNoise", true, None::<&str>)?;
            let sound_separator = PredefinedMenuItem::separator(app)?;
            let mut sound_entries: Vec<&dyn tauri::menu::IsMenuItem<_>> = Vec::new();
            sound_entries.extend(sound_items.iter().map(|i| i as &dyn tauri::menu::IsMenuItem<_>));
            sound_entries.push(&sound_separator);
            sound_entries.push(&sound_home);
            let sound_menu = Submenu::with_items(app, SOUND_LABEL, true, &sound_entries)?;
            let settings = Settings::load(&app.state::<Db>());
            let mascot_item = CheckMenuItem::with_id(app, "mascot", "Mascote", true, settings.mascot, None::<&str>)?;
            // Picked like radio buttons: one checked per group, kept in sync by hand below.
            let mode_items = TIMER_MODES
                .iter()
                .map(|(id, label)| {
                    CheckMenuItem::with_id(app, format!("timer:{id}"), *label, true, settings.timer == *id, None::<&str>)
                })
                .collect::<tauri::Result<Vec<_>>>()?;
            let peek_items = PEEK_CHOICES
                .iter()
                .map(|m| {
                    let label = format!("Mostrar o tempo a cada {m} min");
                    CheckMenuItem::with_id(app, format!("peek:{m}"), label, true, settings.peek_min == *m, None::<&str>)
                })
                .collect::<tauri::Result<Vec<_>>>()?;
            let separator = PredefinedMenuItem::separator(app)?;
            let mut timer_entries: Vec<&dyn tauri::menu::IsMenuItem<_>> = Vec::new();
            timer_entries.extend(mode_items.iter().map(|i| i as &dyn tauri::menu::IsMenuItem<_>));
            timer_entries.push(&separator);
            timer_entries.extend(peek_items.iter().map(|i| i as &dyn tauri::menu::IsMenuItem<_>));
            let timer_menu = Submenu::with_items(app, "Timer", true, &timer_entries)?;
            let reminders_on = routine::reminders_on(&app.state::<Db>());
            let reminders_item =
                CheckMenuItem::with_id(app, "reminders", "Lembretes da rotina", true, reminders_on, None::<&str>)?;
            app.manage(RemindersCheck(reminders_item.clone()));
            let review_item = MenuItem::with_id(app, "review", "Revisão da semana", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Sair do Focora", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &open_item,
                    &home_item,
                    &review_item,
                    &sound_menu,
                    &mascot_item,
                    &reminders_item,
                    &timer_menu,
                    &quit_item,
                ],
            )?;
            let mut tray = TrayIconBuilder::new()
                .tooltip("Focora")
                .menu(&menu)
                .show_menu_on_left_click(true)
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "open" => on_open_shortcut(app),
                    "mascot" => {
                        let on = mascot_item.is_checked().unwrap_or(true);
                        commands::save_setting(app, "mascot", if on { "on" } else { "off" });
                    }
                    "reminders" => {
                        let on = app.state::<RemindersCheck>().0.is_checked().unwrap_or(true);
                        routine::set_reminders(app, on);
                        let st = app.state::<AppState>();
                        let core = st.0.lock().unwrap();
                        commit(app, &core, &app.state::<Db>());
                    }
                    "review" => routine::open_review(app),
                    id if id.starts_with("timer:") || id.starts_with("peek:") => {
                        let (key, value) = id.split_once(':').unwrap();
                        let group = if key == "timer" { &mode_items } else { &peek_items };
                        for item in group {
                            let _ = item.set_checked(item.id().as_ref() == id);
                        }
                        commands::save_setting(app, if key == "timer" { "timer" } else { "peek_min" }, value);
                    }
                    id if id.starts_with("sound:") => sound::open(app, &id["sound:".len()..]),
                    "sound-home" => sound::open_url(app, sound::HOME_URL),
                    "home" => show_home(app),
                    "quit" => {
                        save_now(app);
                        app.exit(0);
                    }
                    _ => {}
                });
            // Mac: a black-and-alpha template the menu bar tints for light and dark mode.
            #[cfg(target_os = "macos")]
            {
                let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray-template.png"))?;
                tray = tray.icon(icon).icon_as_template(true);
            }
            #[cfg(not(target_os = "macos"))]
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;

            focus::start_tracking(app.handle().clone());
            start_hover_tracking(app.handle().clone());
            update::start(app.handle().clone());
            reminders::start(app.handle().clone());
            #[cfg(debug_assertions)]
            dev_open(app.handle().clone());

            // Keep the saved timer fresh in case the app is killed without "Sair".
            let handle = app.handle().clone();
            thread::spawn(move || {
                loop {
                    thread::sleep(Duration::from_secs(15));
                    save_now(&handle);
                }
            });

            let handle = app.handle();
            let st = handle.state::<AppState>();
            let core = st.0.lock().unwrap();
            commit(handle, &core, &handle.state::<Db>());
            drop(core);
            // Launch shows the splash card in the box window (see claim_splash), so it's obvious
            // the app opened. With a task waiting, the card then goes down to the bar: keep the
            // bar hidden until it arrives.
            if resumed && let Some(bar) = handle.get_webview_window("bar") {
                let _ = bar.hide();
            }
            launch_fallback(handle.clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("erro ao iniciar o Focora")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                on_reopen(app);
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (app, event);
        });
}
