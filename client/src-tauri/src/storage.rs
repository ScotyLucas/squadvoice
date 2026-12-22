//! Small JSON files (identity, bookmarks, settings) in the app data directory.

use std::fs;
use std::path::PathBuf;

use tauri::{AppHandle, Manager};

fn file_path(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    let stem = name.strip_suffix(".json").ok_or("invalid file name")?;
    if stem.is_empty()
        || stem.len() > 64
        || !stem
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
    {
        return Err("invalid file name".into());
    }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join(name))
}

#[tauri::command]
pub fn app_file_read(app: AppHandle, name: String) -> Result<Option<String>, String> {
    let path = file_path(&app, &name)?;
    match fs::read_to_string(&path) {
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// Writes atomically (temp file + rename).
#[tauri::command]
pub fn app_file_write(app: AppHandle, name: String, contents: String) -> Result<(), String> {
    let path = file_path(&app, &name)?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, contents).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}
