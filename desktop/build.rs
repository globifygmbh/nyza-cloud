fn main() {
    // The app's own commands get permissions, so only the pages that need them may call them (capabilities/, app.rs).
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
        "tick",
        "toggle_pause",
        "upload_job",
        "cancel_all",
        "resolve_conflicts",
        "retry_failed",
        "clear_list",
        "has_accounts",
        "cancel_add",
        "add_account",
        "fresh_token",
    ])))
    .expect("tauri build");
}
