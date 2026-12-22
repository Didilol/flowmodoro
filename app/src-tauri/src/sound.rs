//! "Sons": opens myNoise in the person's own browser, exactly as anyone visits it.
//! Nothing from myNoise loads inside the app: its author allows links, not integration.
//! The menu lists a few generators; the shortcut reopens the last one picked there.

use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;

use crate::db::Db;

/// Menu label and generator page on mynoise.net.
pub const SOUNDS: [(&str, &str); 6] = [
    ("Tempestade", "stormSoundGenerator"),
    ("Chuva na barraca", "campingRainNoiseGenerator"),
    ("Chuva na janela", "customRainOnWindow"),
    ("Chuva branca", "whiteRainNoiseGenerator"),
    ("Riacho", "healingWaterSoundscapeGenerator"),
    ("Costa irlandesa", "windSeaRainNoiseGenerator"),
];
pub const HOME_URL: &str = "https://mynoise.net/";
const LAST_KEY: &str = "sound_page";

/// The generator the shortcut opens: the last one picked in the menu.
pub fn last(app: &AppHandle) -> &'static str {
    let saved = app.state::<Db>().setting(LAST_KEY);
    SOUNDS
        .iter()
        .map(|(_, page)| *page)
        .find(|page| saved.as_deref() == Some(*page))
        .unwrap_or(SOUNDS[0].1)
}

/// From the menu: opens it and remembers it for the shortcut.
pub fn open(app: &AppHandle, page: &str) {
    if let Some((_, page)) = SOUNDS.iter().find(|(_, p)| *p == page) {
        app.state::<Db>().set_setting(LAST_KEY, page);
        open_url(app, &format!("https://mynoise.net/NoiseMachines/{page}.php"));
    }
}

/// ⌥ S / Ctrl Alt S and the overview's "Sons" button.
pub fn open_last(app: &AppHandle) {
    open(app, last(app));
}

pub fn open_url(app: &AppHandle, url: &str) {
    if let Err(e) = app.opener().open_url(url, None::<&str>) {
        eprintln!("[sons] não abriu o navegador: {e}");
    }
}
