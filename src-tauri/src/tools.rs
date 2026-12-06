use chrono::Utc;
use regex::RegexBuilder;
use serde::{Deserialize, Serialize};
use similar::TextDiff;
use std::fs;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tauri::State;
use tokio::process::Command;
use tokio::time::timeout;
use uuid::Uuid;
use walkdir::WalkDir;

use crate::security::{assert_file_access_allowed, assess_shell_command, CommandRiskLevel};
use crate::state::{AppState, FileSnapshot};
use crate::workspace::{
    get_active_workspace_root, is_ignored_directory, resolve_safe_workspace_path,
};

const MAX_READ_BYTES: usize = 65_536;
const MAX_SEARCH_MATCHES: usize = 80;
const DEFAULT_COMMAND_TIMEOUT_SECS: u64 = 60;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeSearchMatch {
    pub relative_path: String,
    pub line_number: usize,
    pub line_text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditDiffPreview {
    pub relative_path: String,
    pub unified_diff: String,
    pub is_new_file: bool,
    pub occurrences_replaced: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditApplyResult {
    pub relative_path: String,
    pub unified_diff: String,
    pub snapshot_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandExecutionResult {
    pub command: String,
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

#[tauri::command]
pub fn read_workspace_file(
    relative_path: String,
    start_line: Option<usize>,
    end_line: Option<usize>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    assert_file_access_allowed(&relative_path)?;
    let root = get_active_workspace_root(&state)?;
    let full_path = resolve_safe_workspace_path(&root, &relative_path)?;
    let content = fs::read_to_string(&full_path)
        .map_err(|err| format!("Failed to read '{}': {}", relative_path, err))?;

    let lines: Vec<&str> = content.lines().collect();
    let total_lines = lines.len();
    let from = start_line.unwrap_or(1).max(1);
    let to = end_line.unwrap_or(total_lines).min(total_lines);

    if from > total_lines && total_lines > 0 {
        return Ok(format!(
            "File '{}' has only {} lines (requested starting at {}).",
            relative_path, total_lines, from
        ));
    }

    let mut formatted = String::new();
    for (index, line) in lines
        .iter()
        .enumerate()
        .skip(from.saturating_sub(1))
        .take(to.saturating_sub(from.saturating_sub(1)))
    {
        let entry = format!("{:>4} | {}\n", index + 1, line);
        if formatted.len() + entry.len() > MAX_READ_BYTES {
            formatted.push_str("\n... [truncated for context budget] ...");
            break;
        }
        formatted.push_str(&entry);
    }

    Ok(formatted)
}

#[tauri::command]
pub fn list_workspace_directory(
    relative_path: Option<String>,
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let root = get_active_workspace_root(&state)?;
    let target_rel = relative_path.unwrap_or_default();
    let full_path = resolve_safe_workspace_path(&root, &target_rel)?;
    let read_dir = fs::read_dir(&full_path)
        .map_err(|err| format!("Failed to list '{}': {}", target_rel, err))?;

    let mut items = Vec::new();
    for entry_result in read_dir {
        let Ok(entry) = entry_result else { continue };
        let name = entry.file_name().to_string_lossy().to_string();
        let is_dir = entry.path().is_dir();
        if is_dir && is_ignored_directory(&name) {
            continue;
        }
        items.push(if is_dir { format!("{}/", name) } else { name });
    }

    items.sort();
    Ok(items)
}

#[tauri::command]
pub fn search_workspace_code(
    query: String,
    case_sensitive: Option<bool>,
    state: State<'_, AppState>,
) -> Result<Vec<CodeSearchMatch>, String> {
    let root = get_active_workspace_root(&state)?;
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err("Search query cannot be empty".to_string());
    }

    let regex = RegexBuilder::new(&regex::escape(trimmed))
        .case_insensitive(!case_sensitive.unwrap_or(false))
        .build()
        .map_err(|err| format!("Invalid search pattern: {}", err))?;

    let mut matches = Vec::new();
    let walker = WalkDir::new(&root).into_iter().filter_entry(|entry| {
        if entry.depth() == 0 {
            return true;
        }
        let name = entry.file_name().to_string_lossy();
        if entry.file_type().is_dir() {
            return !is_ignored_directory(&name) && !name.starts_with('.');
        }
        true
    });

    for entry_result in walker {
        if matches.len() >= MAX_SEARCH_MATCHES {
            break;
        }
        let Ok(entry) = entry_result else { continue };
        if !entry.file_type().is_file() {
            continue;
        }
        if entry.metadata().map(|meta| meta.len()).unwrap_or(u64::MAX) > 512_000 {
            continue;
        }

        let Ok(content) = fs::read_to_string(entry.path()) else {
            continue;
        };

        let relative_path = entry
            .path()
            .strip_prefix(&root)
            .unwrap_or(entry.path())
            .to_string_lossy()
            .replace('\\', "/");

        if assert_file_access_allowed(&relative_path).is_err() {
            continue;
        }

        for (line_index, line) in content.lines().enumerate() {
            if regex.is_match(line) {
                matches.push(CodeSearchMatch {
                    relative_path: relative_path.clone(),
                    line_number: line_index + 1,
                    line_text: line.chars().take(240).collect(),
                });
                if matches.len() >= MAX_SEARCH_MATCHES {
                    break;
                }
            }
        }
    }

    Ok(matches)
}

#[tauri::command]
pub fn preview_workspace_edit(
    relative_path: String,
    target_text: String,
    replacement_text: String,
    state: State<'_, AppState>,
) -> Result<EditDiffPreview, String> {
    assert_file_access_allowed(&relative_path)?;
    let root = get_active_workspace_root(&state)?;
    let full_path = resolve_safe_workspace_path(&root, &relative_path)?;
    let original = fs::read_to_string(&full_path).map_err(|err| {
        format!(
            "Failed to read '{}' for edit preview: {}",
            relative_path, err
        )
    })?;

    let (updated, count) = compute_replaced_content(&original, &target_text, &replacement_text)?;
    let unified_diff = build_unified_diff(&relative_path, &original, &updated);

    Ok(EditDiffPreview {
        relative_path,
        unified_diff,
        is_new_file: false,
        occurrences_replaced: count,
    })
}

#[tauri::command]
pub fn preview_workspace_write(
    relative_path: String,
    new_content: String,
    state: State<'_, AppState>,
) -> Result<EditDiffPreview, String> {
    assert_file_access_allowed(&relative_path)?;
    let root = get_active_workspace_root(&state)?;
    let full_path = resolve_safe_workspace_path(&root, &relative_path)?;
    let previous = fs::read_to_string(&full_path).ok();
    let is_new_file = previous.is_none();
    let unified_diff = build_unified_diff(
        &relative_path,
        previous.as_deref().unwrap_or(""),
        &new_content,
    );

    Ok(EditDiffPreview {
        relative_path,
        unified_diff,
        is_new_file,
        occurrences_replaced: 1,
    })
}

#[tauri::command]
pub fn apply_workspace_edit(
    relative_path: String,
    target_text: String,
    replacement_text: String,
    state: State<'_, AppState>,
) -> Result<EditApplyResult, String> {
    assert_file_access_allowed(&relative_path)?;
    let root = get_active_workspace_root(&state)?;
    let full_path = resolve_safe_workspace_path(&root, &relative_path)?;
    let original = fs::read_to_string(&full_path)
        .map_err(|err| format!("Failed to read '{}' for edit: {}", relative_path, err))?;

    let (updated, _) = compute_replaced_content(&original, &target_text, &replacement_text)?;
    let unified_diff = build_unified_diff(&relative_path, &original, &updated);
    let snapshot_id = record_snapshot(
        &state,
        &relative_path,
        Some(original),
        format!("Edited {}", relative_path),
    )?;

    fs::write(&full_path, updated)
        .map_err(|err| format!("Failed to write '{}': {}", relative_path, err))?;

    Ok(EditApplyResult {
        relative_path,
        unified_diff,
        snapshot_id,
    })
}

#[tauri::command]
pub fn write_workspace_file(
    relative_path: String,
    content: String,
    state: State<'_, AppState>,
) -> Result<EditApplyResult, String> {
    assert_file_access_allowed(&relative_path)?;
    let root = get_active_workspace_root(&state)?;
    let full_path = resolve_safe_workspace_path(&root, &relative_path)?;
    if let Some(parent) = full_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("Failed to create parent directories: {}", err))?;
    }

    let previous = fs::read_to_string(&full_path).ok();
    let unified_diff =
        build_unified_diff(&relative_path, previous.as_deref().unwrap_or(""), &content);
    let action_label = if previous.is_some() {
        format!("Overwrote {}", relative_path)
    } else {
        format!("Created {}", relative_path)
    };
    let snapshot_id = record_snapshot(&state, &relative_path, previous, action_label)?;

    fs::write(&full_path, content)
        .map_err(|err| format!("Failed to write '{}': {}", relative_path, err))?;

    Ok(EditApplyResult {
        relative_path,
        unified_diff,
        snapshot_id,
    })
}

#[tauri::command]
pub fn list_edit_snapshots(state: State<'_, AppState>) -> Result<Vec<FileSnapshot>, String> {
    let guard = state
        .edit_snapshots
        .lock()
        .map_err(|_| "Snapshot lock poisoned".to_string())?;
    Ok(guard.iter().rev().cloned().collect())
}

#[tauri::command]
pub fn restore_edit_snapshot(
    snapshot_id: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let root = get_active_workspace_root(&state)?;
    let snapshot = {
        let mut guard = state
            .edit_snapshots
            .lock()
            .map_err(|_| "Snapshot lock poisoned".to_string())?;
        let position = guard
            .iter()
            .position(|item| item.id == snapshot_id)
            .ok_or_else(|| format!("Snapshot '{}' not found", snapshot_id))?;
        guard.remove(position)
    };

    let full_path = resolve_safe_workspace_path(&root, &snapshot.relative_path)?;
    match snapshot.previous_content {
        Some(previous_text) => {
            if let Some(parent) = full_path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            fs::write(&full_path, previous_text).map_err(|err| {
                format!("Failed to restore '{}': {}", snapshot.relative_path, err)
            })?;
            Ok(format!("Restored {}", snapshot.relative_path))
        }
        None => {
            if full_path.exists() {
                fs::remove_file(&full_path).map_err(|err| {
                    format!("Failed to remove '{}': {}", snapshot.relative_path, err)
                })?;
            }
            Ok(format!("Removed created file {}", snapshot.relative_path))
        }
    }
}

#[tauri::command]
pub async fn run_workspace_command(
    command: String,
    timeout_secs: Option<u64>,
    state: State<'_, AppState>,
) -> Result<CommandExecutionResult, String> {
    let assessment = assess_shell_command(&command);
    if assessment.risk_level == CommandRiskLevel::Blocked {
        return Err(assessment
            .reason
            .unwrap_or_else(|| "Command blocked by security guardrail".to_string()));
    }
    let root = get_active_workspace_root(&state)?;
    execute_shell_in_directory(
        &root,
        &command,
        timeout_secs.unwrap_or(DEFAULT_COMMAND_TIMEOUT_SECS),
    )
    .await
}

async fn execute_shell_in_directory(
    root: &Path,
    command: &str,
    timeout_secs: u64,
) -> Result<CommandExecutionResult, String> {
    let child = Command::new("/bin/zsh")
        .arg("-lc")
        .arg(command)
        .current_dir(root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| format!("Failed to spawn command: {}", err))?;

    match timeout(Duration::from_secs(timeout_secs), child.wait_with_output()).await {
        Ok(Ok(output)) => {
            let stdout = truncate_output(String::from_utf8_lossy(&output.stdout).to_string());
            let stderr = truncate_output(String::from_utf8_lossy(&output.stderr).to_string());
            Ok(CommandExecutionResult {
                command: command.to_string(),
                exit_code: output.status.code().unwrap_or(-1),
                stdout,
                stderr,
                timed_out: false,
            })
        }
        Ok(Err(err)) => Err(format!("Command execution failed: {}", err)),
        Err(_) => Ok(CommandExecutionResult {
            command: command.to_string(),
            exit_code: -1,
            stdout: String::new(),
            stderr: format!("Command timed out after {} seconds", timeout_secs),
            timed_out: true,
        }),
    }
}

fn compute_replaced_content(
    original: &str,
    target_text: &str,
    replacement_text: &str,
) -> Result<(String, usize), String> {
    if target_text.is_empty() {
        return Err("Target text cannot be empty".to_string());
    }
    let occurrences = original.matches(target_text).count();
    if occurrences == 0 {
        return Err(
            "Target text was not found in the file. Read the file again for exact context."
                .to_string(),
        );
    }
    Ok((original.replace(target_text, replacement_text), occurrences))
}

fn build_unified_diff(relative_path: &str, before: &str, after: &str) -> String {
    TextDiff::from_lines(before, after)
        .unified_diff()
        .context_radius(3)
        .header(
            &format!("a/{}", relative_path),
            &format!("b/{}", relative_path),
        )
        .to_string()
}

fn record_snapshot(
    state: &State<'_, AppState>,
    relative_path: &str,
    previous_content: Option<String>,
    description: String,
) -> Result<String, String> {
    let snapshot_id = Uuid::new_v4().to_string();
    let snapshot = FileSnapshot {
        id: snapshot_id.clone(),
        relative_path: relative_path.to_string(),
        previous_content,
        description,
        created_at: Utc::now().to_rfc3339(),
    };
    let mut guard = state
        .edit_snapshots
        .lock()
        .map_err(|_| "Snapshot lock poisoned".to_string())?;
    guard.push(snapshot);
    if guard.len() > 50 {
        guard.remove(0);
    }
    Ok(snapshot_id)
}

fn truncate_output(text: String) -> String {
    const LIMIT: usize = 24_000;
    if text.len() <= LIMIT {
        text
    } else {
        let mut cut = text.chars().take(LIMIT).collect::<String>();
        cut.push_str("\n... [output truncated] ...");
        cut
    }
}
