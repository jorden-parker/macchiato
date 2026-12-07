mod llm;
mod memory;
mod preview;
mod runtime;
mod security;
mod server;
mod session;
mod state;
mod tools;
mod workspace;

use state::AppState;
use tauri::Manager;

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
        .setup(|app| {
            runtime::cleanup_orphaned_runtime_pid(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            workspace::set_workspace_path,
            workspace::get_workspace_stack,
            workspace::list_workspace_tree,
            workspace::get_workspace_repo_map,
            tools::read_workspace_file,
            tools::list_workspace_directory,
            tools::search_workspace_code,
            tools::find_workspace_files,
            tools::lookup_package_api,
            tools::preview_workspace_edit,
            tools::preview_workspace_multi_edit,
            tools::preview_workspace_write,
            tools::apply_workspace_edit,
            tools::apply_workspace_multi_edit,
            tools::write_workspace_file,
            tools::list_edit_snapshots,
            tools::restore_edit_snapshot,
            tools::run_workspace_command,
            tools::run_quick_diagnostics,
            llm::check_local_runtime,
            llm::stream_chat_completion,
            llm::cancel_chat_stream,
            llm::complete_chat_once,
            llm::prepare_mlx_model,
            llm::warm_local_model,
            runtime::detect_installed_runtimes,
            runtime::get_local_runtime_status,
            runtime::start_local_runtime,
            runtime::stop_local_runtime,
            runtime::pull_ollama_model,
            server::start_dev_server,
            server::stop_dev_server,
            server::list_running_servers,
            server::get_dev_server_logs,
            memory::list_memories,
            memory::save_memory,
            memory::delete_memory,
            memory::search_memories,
            session::list_workspace_sessions,
            session::load_workspace_session,
            session::save_workspace_session,
            session::delete_workspace_session,
            preview::open_preview_browser,
            preview::update_preview_bounds,
            preview::reload_preview_browser,
            preview::open_preview_devtools,
            preview::close_preview_browser,
            assess_command_safety,
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                if window.label() == "main" {
                    let state = window.state::<AppState>();
                    runtime::shutdown_managed_runtime_on_exit(&state);
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running Macchiato");
}
