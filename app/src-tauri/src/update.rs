// Automatic updates from GitHub Releases. Checks in the background, downloads quietly and
// installs only while nothing is being timed, so an update never cuts into a focus session.
// After installing, the app restarts and reopens where it left off.

use std::{thread, time::Duration};

use tauri::{AppHandle, Manager};
use tauri_plugin_updater::UpdaterExt;

use crate::commands::{AppState, box_visible};

const CHECK_EVERY: Duration = Duration::from_secs(6 * 60 * 60);
const IDLE_POLL: Duration = Duration::from_secs(60);

pub fn start(app: AppHandle) {
    // `tauri dev` would otherwise replace itself with the published build,
    // and the Microsoft Store updates its own copy.
    if cfg!(debug_assertions) || from_store() {
        return;
    }
    thread::spawn(move || {
        loop {
            if let Err(e) = tauri::async_runtime::block_on(check_and_install(&app)) {
                eprintln!("atualização: {e}");
            }
            thread::sleep(CHECK_EVERY);
        }
    });
}

/// Installed from the Microsoft Store, i.e. running inside an MSIX package. Our own installer
/// would only put a second copy of the app next to it.
#[cfg(windows)]
fn from_store() -> bool {
    use windows_sys::Win32::Foundation::APPMODEL_ERROR_NO_PACKAGE;
    use windows_sys::Win32::Storage::Packaging::Appx::GetCurrentPackageFullName;
    let mut len = 0u32;
    // Asking only for the name's length: a packaged app answers "buffer too small".
    unsafe { GetCurrentPackageFullName(&mut len, std::ptr::null_mut()) != APPMODEL_ERROR_NO_PACKAGE }
}

#[cfg(not(windows))]
fn from_store() -> bool {
    false
}

/// No timer running and no conversation open in the box.
fn idle(app: &AppHandle) -> bool {
    let timing = {
        let st = app.state::<AppState>();
        let core = st.0.lock().unwrap();
        core.task.as_ref().is_some_and(|t| !t.paused)
    };
    !timing && !box_visible(app)
}

async fn check_and_install(app: &AppHandle) -> tauri_plugin_updater::Result<()> {
    let Some(update) = app.updater()?.check().await? else {
        return Ok(());
    };
    let bytes = update.download(|_, _| {}, || {}).await?;
    while !idle(app) {
        thread::sleep(IDLE_POLL);
    }
    crate::save_now(app);
    update.install(bytes)?;
    app.restart();
}
