use regex::Regex;
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::security::{assess_shell_command, CommandRiskLevel};
use crate::state::{AppState, ManagedServerProcess, RunningServerInfo};
use crate::workspace::get_active_workspace_root;

pub const MAX_SERVER_LOG_LINES: usize = 160;
const MAX_STALE_SERVER_LOG_ENTRIES: usize = 20;
static RECENT_SERVER_IDS: OnceLock<Mutex<Vec<String>>> = OnceLock::new();

fn recent_server_ids() -> &'static Mutex<Vec<String>> {
    RECENT_SERVER_IDS.get_or_init(|| Mutex::new(Vec::new()))
}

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

    let active_ids: HashSet<String> = {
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
        servers.keys().cloned().collect()
    };

    if let Ok(mut recent) = recent_server_ids().lock() {
        recent.push(server_id.clone());
        if recent.len() > 64 {
            let drain_count = recent.len() - 64;
            recent.drain(..drain_count);
        }
    }

    if let Ok(mut logs) = state.server_logs.lock() {
        cleanup_stale_server_logs(&mut logs, &active_ids);
        logs.insert(server_id.clone(), VecDeque::new());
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
                append_server_log(&app_clone, &id_clone, "stdout", &line);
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
                append_server_log(&app_clone, &id_clone, "stderr", &line);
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

#[tauri::command]
pub fn get_dev_server_logs(
    server_id: Option<String>,
    max_lines: Option<usize>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let limit = max_lines.unwrap_or(80).min(MAX_SERVER_LOG_LINES);
    let active_ids: HashSet<String> = state
        .running_servers
        .lock()
        .map_err(|_| "Running servers lock poisoned".to_string())?
        .keys()
        .cloned()
        .collect();
    let logs = state
        .server_logs
        .lock()
        .map_err(|_| "Server logs lock poisoned".to_string())?;
    let recent = recent_server_ids()
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_default();

    Ok(format_dev_server_logs(
        &logs,
        &active_ids,
        &recent,
        server_id.as_deref(),
        limit,
    ))
}

fn append_server_log(app: &AppHandle, server_id: &str, stream: &str, line: &str) {
    let state = app.state::<AppState>();
    if let Ok(mut logs) = state.server_logs.lock() {
        push_log_line(&mut logs, server_id, stream, line);
    };
}

fn push_log_line(
    logs: &mut HashMap<String, VecDeque<String>>,
    server_id: &str,
    stream: &str,
    line: &str,
) {
    let buffer = logs.entry(server_id.to_string()).or_default();
    if buffer.len() >= MAX_SERVER_LOG_LINES {
        buffer.pop_front();
    }
    buffer.push_back(format!("[{}] {}", stream, line));
}

fn cleanup_stale_server_logs(
    logs: &mut HashMap<String, VecDeque<String>>,
    active_ids: &HashSet<String>,
) {
    let stale_count = logs.keys().filter(|id| !active_ids.contains(*id)).count();
    if stale_count > MAX_STALE_SERVER_LOG_ENTRIES {
        logs.retain(|id, _| active_ids.contains(id));
    }
}

fn format_dev_server_logs(
    logs: &HashMap<String, VecDeque<String>>,
    active_ids: &HashSet<String>,
    recent_ids: &[String],
    requested_id: Option<&str>,
    limit: usize,
) -> String {
    let target_id: Option<&str> = match requested_id {
        Some(id) => Some(id),
        None => recent_ids
            .iter()
            .rev()
            .find(|id| active_ids.contains(*id) && logs.contains_key(*id))
            .map(String::as_str)
            .or_else(|| {
                recent_ids
                    .iter()
                    .rev()
                    .find(|id| logs.contains_key(*id))
                    .map(String::as_str)
            })
            .or_else(|| {
                active_ids
                    .iter()
                    .find(|id| logs.contains_key(*id))
                    .map(String::as_str)
            })
            .or_else(|| logs.keys().next().map(String::as_str)),
    };

    let Some(id) = target_id else {
        return "No dev server logs recorded yet.".to_string();
    };
    let Some(buffer) = logs.get(id) else {
        return "No dev server logs recorded yet.".to_string();
    };
    if buffer.is_empty() || limit == 0 {
        return "No dev server logs recorded yet.".to_string();
    }

    let skip = buffer.len().saturating_sub(limit);
    buffer
        .iter()
        .skip(skip)
        .cloned()
        .collect::<Vec<String>>()
        .join("\n")
}

fn extract_local_url(line: &str, pattern: Option<&Regex>) -> Option<String> {
    let regex = pattern?;
    let matched = regex.find(line)?.as_str();
    Some(matched.replace("0.0.0.0", "localhost"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounds_server_log_buffer_and_returns_tail() {
        let mut logs = HashMap::new();
        for idx in 0..(MAX_SERVER_LOG_LINES + 25) {
            push_log_line(&mut logs, "srv-1", "stdout", &format!("line {}", idx));
        }
        assert_eq!(logs["srv-1"].len(), MAX_SERVER_LOG_LINES);

        let active = HashSet::from(["srv-1".to_string()]);
        let tail = format_dev_server_logs(&logs, &active, &["srv-1".to_string()], None, 3);
        assert_eq!(
            tail,
            format!(
                "[stdout] line {}\n[stdout] line {}\n[stdout] line {}",
                MAX_SERVER_LOG_LINES + 22,
                MAX_SERVER_LOG_LINES + 23,
                MAX_SERVER_LOG_LINES + 24
            )
        );
    }

    #[test]
    fn returns_helpful_message_when_empty_and_prefers_recent_server() {
        let mut logs = HashMap::new();
        let active = HashSet::new();
        assert_eq!(
            format_dev_server_logs(&logs, &active, &[], None, 80),
            "No dev server logs recorded yet."
        );

        push_log_line(&mut logs, "srv-old", "stderr", "old error");
        push_log_line(&mut logs, "srv-new", "stderr", "new error");
        let recent = vec!["srv-old".to_string(), "srv-new".to_string()];
        let out = format_dev_server_logs(&logs, &active, &recent, None, 80);
        assert_eq!(out, "[stderr] new error");
    }
}
