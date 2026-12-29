//! ReelMint user interface (egui).

use crate::recorder::{self, Recorder, SourceInfo};
use crate::settings::{Format, Resolution, Settings, SourceKind};
use eframe::egui::{
    self, Color32, CornerRadius, Key, KeyboardShortcut, Margin, Modifiers, RichText, Stroke,
    TextureHandle, TextureOptions,
};
use image::RgbaImage;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::mpsc::{Receiver, TryRecvError};
use std::time::{Duration, Instant};

const BG: Color32 = Color32::from_rgb(11, 15, 20);
const PANEL: Color32 = Color32::from_rgb(21, 28, 38);
const PANEL_2: Color32 = Color32::from_rgb(27, 36, 48);
const BORDER: Color32 = Color32::from_rgb(36, 48, 64);
const TEXT: Color32 = Color32::from_rgb(230, 237, 243);
const TEXT_DIM: Color32 = Color32::from_rgb(147, 161, 177);
const MINT: Color32 = Color32::from_rgb(52, 211, 153);
const MINT_DARK: Color32 = Color32::from_rgb(16, 185, 129);
const DANGER: Color32 = Color32::from_rgb(248, 113, 113);
const DANGER_DARK: Color32 = Color32::from_rgb(220, 70, 70);
const AMBER: Color32 = Color32::from_rgb(251, 191, 36);
const INK: Color32 = Color32::from_rgb(4, 32, 26);

type Job<T> = Receiver<Result<T, String>>;

struct Notice {
    text: String,
    error: bool,
}

pub struct ReelMintApp {
    settings: Settings,
    sources: Vec<SourceInfo>,
    selected_id: Option<u32>,
    recorder: Option<Recorder>,
    finishing: Option<Job<PathBuf>>,
    shot_job: Option<Job<(PathBuf, RgbaImage)>>,
    shot_texture: Option<TextureHandle>,
    last_output: Option<PathBuf>,
    last_elapsed: Duration,
    notice: Option<Notice>,
    output_dir: PathBuf,
}

/// Non-blocking check for a background result. Clears the slot when done.
fn poll_job<T>(slot: &mut Option<Job<T>>) -> Option<Result<T, String>> {
    let rx = slot.as_ref()?;
    match rx.try_recv() {
        Ok(result) => {
            *slot = None;
            Some(result)
        }
        Err(TryRecvError::Empty) => None,
        Err(TryRecvError::Disconnected) => {
            *slot = None;
            Some(Err("A background task ended unexpectedly.".to_string()))
        }
    }
}

fn file_name(p: &Path) -> String {
    p.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn fmt_duration(d: Duration) -> String {
    let s = d.as_secs();
    format!("{:02}:{:02}:{:02}", s / 3600, (s % 3600) / 60, s % 60)
}

fn shortcut(key: Key) -> KeyboardShortcut {
    KeyboardShortcut::new(
        Modifiers {
            ctrl: true,
            shift: true,
            ..Default::default()
        },
        key,
    )
}

fn open_path(path: &Path, reveal_parent: bool) {
    let target: &Path = if reveal_parent {
        path.parent().unwrap_or(path)
    } else {
        path
    };
    let program = if cfg!(target_os = "windows") {
        "explorer"
    } else if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    let _ = Command::new(program).arg(target).spawn();
}

fn audio_hint() -> &'static str {
    if cfg!(target_os = "macos") {
        "System audio on macOS needs a loopback device such as BlackHole."
    } else if cfg!(target_os = "linux") {
        "System audio uses a PulseAudio/PipeWire monitor source."
    } else {
        "System audio uses WASAPI loopback."
    }
}

fn panel_frame() -> egui::Frame {
    egui::Frame::new()
        .fill(PANEL)
        .stroke(Stroke::new(1.0, BORDER))
        .inner_margin(Margin::symmetric(16, 12))
}

fn card_frame() -> egui::Frame {
    egui::Frame::new()
        .fill(PANEL)
        .stroke(Stroke::new(1.0, BORDER))
        .corner_radius(CornerRadius::same(16))
        .inner_margin(Margin::same(20))
}

fn action_button(text: &str, fill: Color32, fg: Color32) -> egui::Button<'static> {
    egui::Button::new(RichText::new(text).strong().size(15.0).color(fg))
        .fill(fill)
        .min_size(egui::vec2(150.0, 42.0))
        .corner_radius(CornerRadius::same(10))
}

fn secondary_button(text: &str) -> egui::Button<'static> {
    egui::Button::new(RichText::new(text).size(14.0).color(TEXT))
        .fill(PANEL_2)
        .min_size(egui::vec2(130.0, 42.0))
        .corner_radius(CornerRadius::same(10))
}

fn section(ui: &mut egui::Ui, title: &str) {
    ui.add_space(14.0);
    ui.label(RichText::new(title).small().strong().color(TEXT_DIM));
    ui.add_space(4.0);
}

fn labeled(ui: &mut egui::Ui, title: &str, add: impl FnOnce(&mut egui::Ui)) {
    ui.label(RichText::new(title).small().color(TEXT_DIM));
    add(ui);
    ui.add_space(6.0);
}

impl ReelMintApp {
    pub fn new(cc: &eframe::CreationContext<'_>, settings: Settings) -> Self {
        cc.egui_ctx.set_visuals(egui::Visuals::dark());
        cc.egui_ctx.style_mut(|s| {
            s.spacing.item_spacing = egui::vec2(10.0, 10.0);
            s.visuals.selection.bg_fill = Color32::from_rgba_unmultiplied(52, 211, 153, 90);
            s.visuals.hyperlink_color = MINT;
        });

        let output_dir = dirs::video_dir()
            .or_else(dirs::home_dir)
            .unwrap_or_else(|| PathBuf::from("."))
            .join("ReelMint");

        let mut app = Self {
            settings,
            sources: Vec::new(),
            selected_id: None,
            recorder: None,
            finishing: None,
            shot_job: None,
            shot_texture: None,
            last_output: None,
            last_elapsed: Duration::ZERO,
            notice: None,
            output_dir,
        };
        app.refresh_sources();
        app
    }

    fn refresh_sources(&mut self) {
        self.sources = recorder::list_sources();
        self.ensure_selection();
    }

    /// Keep a valid source selected for the current source kind.
    fn ensure_selection(&mut self) {
        let kind = self.settings.source_kind;
        let valid = self
            .sources
            .iter()
            .any(|s| s.kind == kind && Some(s.id) == self.selected_id);
        if !valid {
            self.selected_id = self
                .sources
                .iter()
                .find(|s| s.kind == kind)
                .map(|s| s.id);
        }
    }

    fn selected_source(&self) -> Option<SourceInfo> {
        let id = self.selected_id?;
        self.sources
            .iter()
            .find(|s| s.id == id && s.kind == self.settings.source_kind)
            .cloned()
    }

    fn info(&mut self, text: impl Into<String>) {
        self.notice = Some(Notice {
            text: text.into(),
            error: false,
        });
    }

    fn fail(&mut self, text: impl Into<String>) {
        self.notice = Some(Notice {
            text: text.into(),
            error: true,
        });
    }

    fn busy(&self) -> bool {
        self.recorder.is_some() || self.finishing.is_some()
    }

    fn start_recording(&mut self) {
        if self.busy() {
            return;
        }
        let Some(source) = self.selected_source() else {
            self.fail("Choose a screen or window first.");
            return;
        };
        match Recorder::start(&self.settings, &source, &self.output_dir) {
            Ok((rec, warnings)) => {
                self.recorder = Some(rec);
                if warnings.is_empty() {
                    self.info("Recording started.");
                } else {
                    self.fail(warnings.join("  ·  "));
                }
            }
            Err(e) => self.fail(e),
        }
    }

    fn toggle_pause(&mut self) {
        let Some(rec) = self.recorder.as_mut() else {
            return;
        };
        rec.toggle_pause();
        let paused = rec.is_paused();
        self.info(if paused { "Paused." } else { "Resumed." });
    }

    fn stop_recording(&mut self) {
        if let Some(rec) = self.recorder.take() {
            self.last_elapsed = rec.elapsed();
            self.finishing = Some(rec.stop());
            self.info("Saving recording…");
        }
    }

    fn take_screenshot(&mut self) {
        if self.shot_job.is_some() {
            return;
        }
        let Some(source) = self.selected_source() else {
            self.fail("Choose a screen or window first.");
            return;
        };
        self.shot_job = Some(recorder::spawn_screenshot(
            source.kind,
            source.id,
            self.output_dir.clone(),
        ));
        self.info("Capturing screenshot…");
    }

    fn poll(&mut self, ctx: &egui::Context) {
        if let Some(result) = poll_job(&mut self.finishing) {
            match result {
                Ok(path) => {
                    self.info(format!("Saved {}", file_name(&path)));
                    self.shot_texture = None;
                    self.last_output = Some(path);
                }
                Err(e) => self.fail(e),
            }
        }
        if let Some(result) = poll_job(&mut self.shot_job) {
            match result {
                Ok((path, img)) => {
                    let size = [img.width() as usize, img.height() as usize];
                    let color = egui::ColorImage::from_rgba_unmultiplied(size, img.as_raw());
                    self.shot_texture =
                        Some(ctx.load_texture("screenshot", color, TextureOptions::LINEAR));
                    self.info(format!("Screenshot saved: {}", file_name(&path)));
                    self.last_output = Some(path);
                }
                Err(e) => self.fail(e),
            }
        }
    }

    fn handle_shortcuts(&mut self, ctx: &egui::Context) {
        let rec = ctx.input_mut(|i| i.consume_shortcut(&shortcut(Key::R)));
        let pause = ctx.input_mut(|i| i.consume_shortcut(&shortcut(Key::P)));
        let shot = ctx.input_mut(|i| i.consume_shortcut(&shortcut(Key::S)));
        if rec {
            if self.recorder.is_some() {
                self.stop_recording();
            } else {
                self.start_recording();
            }
        }
        if pause {
            self.toggle_pause();
        }
        if shot {
            self.take_screenshot();
        }
    }

    fn state_label(&self) -> (String, Color32) {
        if let Some(rec) = &self.recorder {
            if rec.is_paused() {
                (format!("PAUSED  {}", fmt_duration(rec.elapsed())), AMBER)
            } else {
                (format!("REC  {}", fmt_duration(rec.elapsed())), DANGER)
            }
        } else if self.finishing.is_some() {
            ("SAVING".to_string(), TEXT_DIM)
        } else {
            ("READY".to_string(), MINT)
        }
    }

    fn header_ui(&mut self, ui: &mut egui::Ui) {
        ui.horizontal(|ui| {
            ui.label(RichText::new("ReelMint").size(20.0).strong().color(MINT));
            ui.label(RichText::new("Screen recorder").color(TEXT_DIM));
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                let (text, color) = self.state_label();
                ui.label(RichText::new(text).strong().color(color));
            });
        });
    }

    fn status_ui(&mut self, ui: &mut egui::Ui) {
        ui.horizontal(|ui| {
            match &self.notice {
                Some(n) => {
                    let color = if n.error { DANGER } else { MINT };
                    ui.label(RichText::new(&n.text).color(color));
                }
                None => {
                    ui.label(RichText::new("Ready.").color(TEXT_DIM));
                }
            }
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                ui.label(
                    RichText::new("Ctrl+Shift+R record  ·  P pause  ·  S screenshot")
                        .small()
                        .color(TEXT_DIM),
                );
            });
        });
    }

    fn stage_ui(&mut self, ui: &mut egui::Ui) {
        let recording = self.recorder.is_some();
        let paused = self.recorder.as_ref().map_or(false, |r| r.is_paused());
        let finishing = self.finishing.is_some();
        let shot_busy = self.shot_job.is_some();

        let timer = match &self.recorder {
            Some(r) => fmt_duration(r.elapsed()),
            None => fmt_duration(self.last_elapsed),
        };
        let (headline, color, detail) = if recording && paused {
            ("Paused", AMBER, "Press Resume to continue.")
        } else if recording {
            ("Recording", DANGER, "Your screen is being captured.")
        } else if finishing {
            ("Saving", TEXT_DIM, "Encoding and muxing your video…")
        } else {
            (
                "Ready to record",
                MINT,
                "Pick a source in Settings, then press Start recording.",
            )
        };

        card_frame().show(ui, |ui| {
            ui.set_min_height(240.0);
            ui.vertical_centered(|ui| {
                ui.add_space(18.0);
                ui.label(RichText::new(timer).size(56.0).monospace().strong().color(TEXT));
                ui.label(RichText::new(headline).size(18.0).strong().color(color));
                ui.label(RichText::new(detail).color(TEXT_DIM));
                ui.add_space(22.0);

                ui.horizontal(|ui| {
                    let (main_text, main_fill, main_fg) = if recording {
                        ("Stop", DANGER_DARK, TEXT)
                    } else {
                        ("Start recording", MINT, INK)
                    };
                    if ui
                        .add_enabled(!finishing, action_button(main_text, main_fill, main_fg))
                        .clicked()
                    {
                        if recording {
                            self.stop_recording();
                        } else {
                            self.start_recording();
                        }
                    }

                    let pause_text = if paused { "Resume" } else { "Pause" };
                    if ui
                        .add_enabled(recording, secondary_button(pause_text))
                        .clicked()
                    {
                        self.toggle_pause();
                    }

                    if ui
                        .add_enabled(!finishing && !shot_busy, secondary_button("Screenshot"))
                        .clicked()
                    {
                        self.take_screenshot();
                    }
                });
            });
        });

        if let Some(path) = self.last_output.clone() {
            ui.add_space(14.0);
            card_frame().show(ui, |ui| {
                ui.label(RichText::new("LAST CAPTURE").small().strong().color(TEXT_DIM));
                ui.label(RichText::new(file_name(&path)).strong().color(TEXT));
                let is_png = path
                    .extension()
                    .map_or(false, |e| e.to_string_lossy() == "png");
                if let (true, Some(tex)) = (is_png, self.shot_texture.as_ref()) {
                    ui.add(egui::Image::new(tex).max_height(180.0));
                }
                ui.horizontal(|ui| {
                    if ui.add(secondary_button("Open file")).clicked() {
                        open_path(&path, false);
                    }
                    if ui.add(secondary_button("Show in folder")).clicked() {
                        open_path(&path, true);
                    }
                });
            });
        }
    }

    fn settings_ui(&mut self, ui: &mut egui::Ui) {
        let locked = self.busy();
        let mut changed = false;
        let mut refresh = false;

        ui.label(RichText::new("Settings").size(18.0).strong().color(TEXT));
        if locked {
            ui.label(RichText::new("Locked while recording.").small().color(AMBER));
        }

        let _ = ui.add_enabled_ui(!locked, |ui| {
            section(ui, "SOURCE");
            ui.horizontal(|ui| {
                for (kind, label) in [(SourceKind::Screen, "Screen"), (SourceKind::Window, "Window")] {
                    if ui
                        .selectable_label(self.settings.source_kind == kind, label)
                        .clicked()
                    {
                        self.settings.source_kind = kind;
                        changed = true;
                    }
                }
            });
            ui.add_space(6.0);
            let kind = self.settings.source_kind;
            let current = self
                .selected_source()
                .map(|s| s.label)
                .unwrap_or_else(|| "No sources found".to_string());
            egui::ComboBox::from_id_salt("source_pick")
                .width(ui.available_width())
                .selected_text(current)
                .show_ui(ui, |ui| {
                    for s in self.sources.iter().filter(|s| s.kind == kind) {
                        ui.selectable_value(&mut self.selected_id, Some(s.id), s.label.as_str());
                    }
                });
            if ui.button("Refresh sources").clicked() {
                refresh = true;
            }

            section(ui, "QUALITY");
            labeled(ui, "Resolution", |ui| {
                egui::ComboBox::from_id_salt("resolution")
                    .width(ui.available_width())
                    .selected_text(self.settings.resolution.label())
                    .show_ui(ui, |ui| {
                        for r in [
                            Resolution::Native,
                            Resolution::P1080,
                            Resolution::P720,
                            Resolution::P480,
                        ] {
                            if ui
                                .selectable_value(&mut self.settings.resolution, r, r.label())
                                .clicked()
                            {
                                changed = true;
                            }
                        }
                    });
            });
            labeled(ui, "Frame rate", |ui| {
                egui::ComboBox::from_id_salt("fps")
                    .width(ui.available_width())
                    .selected_text(format!("{} fps", self.settings.fps))
                    .show_ui(ui, |ui| {
                        for f in [15u32, 24, 30, 60] {
                            if ui
                                .selectable_value(&mut self.settings.fps, f, format!("{f} fps"))
                                .clicked()
                            {
                                changed = true;
                            }
                        }
                    });
            });
            labeled(ui, "Format", |ui| {
                egui::ComboBox::from_id_salt("format")
                    .width(ui.available_width())
                    .selected_text(self.settings.format.label())
                    .show_ui(ui, |ui| {
                        for f in [Format::Mp4, Format::Webm] {
                            if ui
                                .selectable_value(&mut self.settings.format, f, f.label())
                                .clicked()
                            {
                                changed = true;
                            }
                        }
                    });
            });

            section(ui, "AUDIO");
            if ui
                .checkbox(&mut self.settings.system_audio, "System audio")
                .changed()
            {
                changed = true;
            }
            if ui.checkbox(&mut self.settings.mic, "Microphone").changed() {
                changed = true;
            }
            ui.label(RichText::new(audio_hint()).small().color(TEXT_DIM));

            section(ui, "OUTPUT");
            ui.label(
                RichText::new(self.output_dir.display().to_string())
                    .small()
                    .color(TEXT_DIM),
            );
            ui.horizontal(|ui| {
                if ui.button("Open folder").clicked() {
                    let _ = fs::create_dir_all(&self.output_dir);
                    open_path(&self.output_dir, false);
                }
                if ui.button("Reset to defaults").clicked() {
                    self.settings = Settings::default();
                    changed = true;
                }
            });
        });

        if refresh {
            self.refresh_sources();
        }
        if changed {
            self.ensure_selection();
            self.settings.save();
        }
    }
}

impl eframe::App for ReelMintApp {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        self.handle_shortcuts(ctx);
        self.poll(ctx);

        if self.recorder.as_ref().map_or(false, |r| r.has_failed()) {
            self.stop_recording();
            self.fail("Recording stopped unexpectedly. Saving what was captured…");
        }

        if self.busy() || self.shot_job.is_some() {
            ctx.request_repaint_after(Duration::from_millis(150));
        }

        egui::TopBottomPanel::top("header")
            .frame(panel_frame())
            .show(ctx, |ui| self.header_ui(ui));

        egui::TopBottomPanel::bottom("status")
            .frame(panel_frame())
            .show(ctx, |ui| self.status_ui(ui));

        egui::SidePanel::right("settings")
            .exact_width(290.0)
            .resizable(false)
            .frame(panel_frame().inner_margin(Margin::same(18)))
            .show(ctx, |ui| {
                egui::ScrollArea::vertical().show(ui, |ui| self.settings_ui(ui));
            });

        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(BG).inner_margin(Margin::same(16)))
            .show(ctx, |ui| {
                egui::ScrollArea::vertical().show(ui, |ui| self.stage_ui(ui));
            });
    }
}
