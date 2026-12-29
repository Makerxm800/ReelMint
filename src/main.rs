//! ReelMint — a clean, fast, full-featured screen recorder.
//! Native Rust desktop app built with egui (no browser, no HTML).

mod app;
mod audio;
mod recorder;
mod settings;

use eframe::egui;

fn main() -> eframe::Result<()> {
    let settings = settings::Settings::load();
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_title("ReelMint")
            .with_inner_size([980.0, 660.0])
            .with_min_inner_size([760.0, 540.0]),
        ..Default::default()
    };
    eframe::run_native(
        "ReelMint",
        options,
        Box::new(|cc| Ok(Box::new(app::ReelMintApp::new(cc, settings)))),
    )
}
