use regex::Regex;
use serde::Serialize;
use std::process::Stdio;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::security::{assess_shell_command, CommandRiskLevel};
use crate::state::{AppState, ManagedServerProcess, RunningServerInfo};
use crate::workspace::get_active_workspace_root;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DevServerLogPayload {
    server_id: String,
    stream: String,
    line: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DevServerUrlPayload {
    server_id: String,
    url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DevServerExitedPayload {
    server_id: String,
}

#[tauri::command]
pub async fn start_dev_server(
    command: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<RunningServerInfo, String> {
    let assessment = assess_shell_command(&command);
    if assessment.risk_level == CommandRiskLevel::Blocked {
        return Err(assessment
            .reason
            .unwrap_or_else(|| "Command blocked by security policy".to_string()));
    }

    let root = get_active_workspace_root(&state)?;
    let server_id = Uuid::new_v4().to_string();

    let mut child = Command::new("/bin/zsh")
        .arg("-lc")
        .arg(&command)
        .current_dir(root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|err| format!("Failed to start dev server '{}': {}", command, err))?;

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();

    let info = RunningServerInfo {
        id: server_id.clone(),
        command: command.clone(),
        detected_url: None,
    };

    {
        let mut servers = state
            .running_servers
            .lock()
            .map_err(|_| "Running servers lock poisoned".to_string())?;
        servers.insert(
            server_id.clone(),
            ManagedServerProcess {
                info: info.clone(),
                shutdown_sender: Some(shutdown_tx),
            },
        );
    }

    let url_pattern = Regex::new(r"https?://(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d+").ok();

    if let Some(out_stream) = stdout {
        let app_clone = app.clone();
        let id_clone = server_id.clone();
        let regex_clone = url_pattern.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(out_stream).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                if let Some(detected) = extract_local_url(&line, regex_clone.as_ref()) {
                    let _ = app_clone.emit(
                        "dev-server-url",
                        DevServerUrlPayload {
                            server_id: id_clone.clone(),
                            url: detected,
                        },
                    );
                }
                let _ = app_clone.emit(
                    "dev-server-log",
                    DevServerLogPayload {
                        server_id: id_clone.clone(),
                        stream: "stdout".to_string(),
                        line,
                    },
                );
            }
        });
    }

    if let Some(err_stream) = stderr {
        let app_clone = app.clone();
        let id_clone = server_id.clone();
        let regex_clone = url_pattern;
        tokio::spawn(async move {
            let mut reader = BufReader::new(err_stream).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                if let Some(detected) = extract_local_url(&line, regex_clone.as_ref()) {
                    let _ = app_clone.emit(
                        "dev-server-url",
                        DevServerUrlPayload {
                            server_id: id_clone.clone(),
                            url: detected,
                        },
                    );
                }
                let _ = app_clone.emit(
                    "dev-server-log",
                    DevServerLogPayload {
                        server_id: id_clone.clone(),
                        stream: "stderr".to_string(),
                        line,
                    },
                );
            }
        });
    }

    let app_for_exit = app.clone();
    let id_for_exit = server_id.clone();
    tokio::spawn(async move {
        tokio::select! {
            _ = &mut shutdown_rx => {
                let _ = child.kill().await;
            }
            _ = child.wait() => {}
        }
        let _ = app_for_exit.emit(
            "dev-server-exited",
            DevServerExitedPayload {
                server_id: id_for_exit,
            },
        );
    });

    Ok(info)
}

#[tauri::command]
pub fn stop_dev_server(server_id: String, state: State<'_, AppState>) -> Result<(), String> {
    let mut servers = state
        .running_servers
        .lock()
        .map_err(|_| "Running servers lock poisoned".to_string())?;
    if let Some(mut process) = servers.remove(&server_id) {
        if let Some(sender) = process.shutdown_sender.take() {
            let _ = sender.send(());
        }
    }
    Ok(())
}

#[tauri::command]
pub fn list_running_servers(state: State<'_, AppState>) -> Result<Vec<RunningServerInfo>, String> {
    let servers = state
        .running_servers
        .lock()
        .map_err(|_| "Running servers lock poisoned".to_string())?;
    Ok(servers.values().map(|proc| proc.info.clone()).collect())
}

fn extract_local_url(line: &str, pattern: Option<&Regex>) -> Option<String> {
    let regex = pattern?;
    let matched = regex.find(line)?.as_str();
    Some(matched.replace("0.0.0.0", "localhost"))
}
