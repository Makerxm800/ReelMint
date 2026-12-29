//! App settings + persistence (JSON in the OS config dir).

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SourceKind {
    Screen,
    Window,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Resolution {
    Native,
    P1080,
    P720,
    P480,
}

impl Resolution {
    pub fn label(&self) -> &'static str {
        match self {
            Resolution::Native => "Source (native)",
            Resolution::P1080 => "1080p (1920×1080)",
            Resolution::P720 => "720p (1280×720)",
            Resolution::P480 => "480p (854×480)",
        }
    }

    /// Target (width, height), or `None` for native resolution.
    pub fn dims(&self) -> Option<(u32, u32)> {
        match self {
            Resolution::Native => None,
            Resolution::P1080 => Some((1920, 1080)),
            Resolution::P720 => Some((1280, 720)),
            Resolution::P480 => Some((854, 480)),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Mp4,
    Webm,
}

impl Format {
    pub fn label(&self) -> &'static str {
        match self {
            Format::Mp4 => "MP4",
            Format::Webm => "WebM",
        }
    }

    pub fn extension(&self) -> &'static str {
        match self {
            Format::Mp4 => "mp4",
            Format::Webm => "webm",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Settings {
    pub source_kind: SourceKind,
    pub resolution: Resolution,
    pub fps: u32,
    pub format: Format,
    pub system_audio: bool,
    pub mic: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            source_kind: SourceKind::Screen,
            resolution: Resolution::Native,
            fps: 30,
            format: Format::Mp4,
            system_audio: true,
            mic: false,
        }
    }
}

impl Settings {
    pub fn load() -> Self {
        match settings_path() {
            Some(path) => match fs::read_to_string(&path) {
                Ok(text) => serde_json::from_str(&text).unwrap_or_default(),
                Err(_) => Settings::default(),
            },
            None => Settings::default(),
        }
    }

    pub fn save(&self) {
        if let Some(path) = settings_path() {
            if let Some(parent) = path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            if let Ok(text) = serde_json::to_string_pretty(self) {
                let _ = fs::write(path, text);
            }
        }
    }
}

fn settings_path() -> Option<PathBuf> {
    dirs::config_dir().map(|d| d.join("reelmint").join("settings.json"))
}
