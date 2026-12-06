mod llm;
mod preview;
mod security;
mod server;
mod state;
mod tools;
mod workspace;

use state::AppState;

#[tauri::command]
fn assess_command_safety(command: String) -> security::CommandSafetyAssessment {
    security::assess_shell_command(&command)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            workspace::set_workspace_path,
            workspace::get_workspace_stack,
            workspace::list_workspace_tree,
            tools::read_workspace_file,
            tools::list_workspace_directory,
            tools::search_workspace_code,
            tools::preview_workspace_edit,
            tools::preview_workspace_write,
            tools::apply_workspace_edit,
            tools::write_workspace_file,
            tools::list_edit_snapshots,
            tools::restore_edit_snapshot,
            tools::run_workspace_command,
            llm::check_local_runtime,
            llm::stream_chat_completion,
            llm::cancel_chat_stream,
            server::start_dev_server,
            server::stop_dev_server,
            server::list_running_servers,
            preview::open_preview_browser,
            preview::update_preview_bounds,
            preview::reload_preview_browser,
            preview::open_preview_devtools,
            preview::close_preview_browser,
            assess_command_safety,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Macchiato");
}
