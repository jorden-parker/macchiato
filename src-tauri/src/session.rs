use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

use crate::memory::workspace_memory_key;
use crate::state::AppState;

pub const MAX_SESSIONS_PER_WORKSPACE: usize = 12;
pub const MAX_TOOL_OUTPUT_CHARS_IN_SESSION: usize = 8_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConversationCheckpoint {
    pub summary: String,
    pub compacted_turn_count: usize,
    pub compacted_through_turn_id: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredSession {
    pub id: String,
    pub title: String,
    pub turns: Vec<Value>,
    pub checkpoint: Option<ConversationCheckpoint>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummaryInfo {
    pub id: String,
    pub title: String,
    pub turn_count: usize,
    pub has_checkpoint: bool,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSessionsSnapshot {
    pub active_session: Option<StoredSession>,
    pub sessions: Vec<SessionSummaryInfo>,
}

fn resolve_sessions_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| path.join("sessions"))
        .map_err(|err| format!("Failed to resolve app data directory: {}", err))
}

fn optional_workspace_root(state: &State<'_, AppState>) -> Result<Option<PathBuf>, String> {
    state
        .workspace_root
        .lock()
        .map(|guard| guard.clone())
        .map_err(|_| "Workspace lock poisoned".to_string())
}

fn store_path_for_workspace(base_dir: &Path, workspace_root: Option<&Path>) -> PathBuf {
    let key = workspace_root
        .map(workspace_memory_key)
        .unwrap_or_else(|| "scratch".to_string());
    base_dir.join(format!("{}.json", key))
}

fn bound_text(text: &str, max_chars: usize) -> String {
    let char_count = text.chars().count();
    if char_count <= max_chars {
        return text.to_string();
    }
    const SUFFIX: &str = "\n...[truncated]";
    let suffix_chars = SUFFIX.chars().count();
    if max_chars <= suffix_chars {
        return text.chars().take(max_chars).collect();
    }
    let prefix_len = max_chars - suffix_chars;
    let mut out: String = text.chars().take(prefix_len).collect();
    out.push_str(SUFFIX);
    out
}

fn normalize_session(mut session: StoredSession) -> Result<StoredSession, String> {
    let trimmed_id = session.id.trim().to_string();
    if trimmed_id.is_empty() {
        return Err("Session id must not be empty.".to_string());
    }
    session.id = trimmed_id;

    for turn in &mut session.turns {
        let Some(turn_obj) = turn.as_object_mut() else {
            continue;
        };
        let Some(tool_calls) = turn_obj
            .get_mut("toolCalls")
            .and_then(|value| value.as_array_mut())
        else {
            continue;
        };
        for call in tool_calls {
            let Some(call_obj) = call.as_object_mut() else {
                continue;
            };
            if let Some(Value::String(output)) = call_obj.get_mut("output") {
                if output.chars().count() > MAX_TOOL_OUTPUT_CHARS_IN_SESSION {
                    *output = bound_text(output, MAX_TOOL_OUTPUT_CHARS_IN_SESSION);
                }
            }
        }
    }

    Ok(session)
}

fn read_sessions_from_file(path: &Path) -> Result<Vec<StoredSession>, String> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(path)
        .map_err(|err| format!("Failed to read session store '{}': {}", path.display(), err))?;
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str::<Vec<StoredSession>>(&raw).map_err(|err| {
        format!(
            "Failed to parse session store '{}': {}",
            path.display(),
            err
        )
    })
}

fn write_sessions_atomically(path: &Path, sessions: &[StoredSession]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| {
            format!(
                "Failed to create session directory '{}': {}",
                parent.display(),
                err
            )
        })?;
    }

    let serialized = serde_json::to_string_pretty(sessions)
        .map_err(|err| format!("Failed to serialize sessions: {}", err))?;

    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("sessions.json");
    let tmp_path = path.with_file_name(format!(".{}.{}.tmp", file_name, Uuid::new_v4()));

    fs::write(&tmp_path, serialized).map_err(|err| {
        format!(
            "Failed to write temporary session file '{}': {}",
            tmp_path.display(),
            err
        )
    })?;

    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed to commit session file '{}': {}",
            path.display(),
            err
        ));
    }

    Ok(())
}

fn build_snapshot(mut sessions: Vec<StoredSession>) -> WorkspaceSessionsSnapshot {
    sessions.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    let summaries = sessions
        .iter()
        .map(|session| SessionSummaryInfo {
            id: session.id.clone(),
            title: session.title.clone(),
            turn_count: session.turns.len(),
            has_checkpoint: session.checkpoint.is_some(),
            updated_at: session.updated_at.clone(),
        })
        .collect();
    let active_session = sessions.into_iter().next();

    WorkspaceSessionsSnapshot {
        active_session,
        sessions: summaries,
    }
}

pub fn list_sessions_in_dir(
    base_dir: &Path,
    workspace_root: Option<&Path>,
) -> Result<WorkspaceSessionsSnapshot, String> {
    let store_path = store_path_for_workspace(base_dir, workspace_root);
    let sessions = read_sessions_from_file(&store_path)?;
    Ok(build_snapshot(sessions))
}

pub fn load_session_in_dir(
    base_dir: &Path,
    workspace_root: Option<&Path>,
    session_id: &str,
) -> Result<Option<StoredSession>, String> {
    let trimmed_id = session_id.trim();
    if trimmed_id.is_empty() {
        return Ok(None);
    }
    let store_path = store_path_for_workspace(base_dir, workspace_root);
    let sessions = read_sessions_from_file(&store_path)?;
    Ok(sessions.into_iter().find(|s| s.id == trimmed_id))
}

pub fn save_session_in_dir(
    base_dir: &Path,
    workspace_root: Option<&Path>,
    session: StoredSession,
) -> Result<WorkspaceSessionsSnapshot, String> {
    let normalized = normalize_session(session)?;
    let store_path = store_path_for_workspace(base_dir, workspace_root);
    let mut sessions = read_sessions_from_file(&store_path)?;

    sessions.retain(|existing| existing.id != normalized.id);
    sessions.insert(0, normalized);
    sessions.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    sessions.truncate(MAX_SESSIONS_PER_WORKSPACE);

    write_sessions_atomically(&store_path, &sessions)?;
    Ok(build_snapshot(sessions))
}

pub fn delete_session_in_dir(
    base_dir: &Path,
    workspace_root: Option<&Path>,
    session_id: &str,
) -> Result<WorkspaceSessionsSnapshot, String> {
    let trimmed_id = session_id.trim();
    let store_path = store_path_for_workspace(base_dir, workspace_root);
    let mut sessions = read_sessions_from_file(&store_path)?;
    let original_len = sessions.len();
    sessions.retain(|existing| existing.id != trimmed_id);

    if sessions.len() != original_len {
        write_sessions_atomically(&store_path, &sessions)?;
    }

    Ok(build_snapshot(sessions))
}

#[tauri::command]
pub fn list_workspace_sessions(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<WorkspaceSessionsSnapshot, String> {
    let base_dir = resolve_sessions_dir(&app)?;
    let workspace_root = optional_workspace_root(&state)?;
    list_sessions_in_dir(&base_dir, workspace_root.as_deref())
}

#[tauri::command]
pub fn load_workspace_session(
    session_id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<StoredSession>, String> {
    let base_dir = resolve_sessions_dir(&app)?;
    let workspace_root = optional_workspace_root(&state)?;
    load_session_in_dir(&base_dir, workspace_root.as_deref(), &session_id)
}

#[tauri::command]
pub fn save_workspace_session(
    session: StoredSession,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<WorkspaceSessionsSnapshot, String> {
    let base_dir = resolve_sessions_dir(&app)?;
    let workspace_root = optional_workspace_root(&state)?;
    save_session_in_dir(&base_dir, workspace_root.as_deref(), session)
}

#[tauri::command]
pub fn delete_workspace_session(
    session_id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<WorkspaceSessionsSnapshot, String> {
    let base_dir = resolve_sessions_dir(&app)?;
    let workspace_root = optional_workspace_root(&state)?;
    delete_session_in_dir(&base_dir, workspace_root.as_deref(), &session_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "macchiato_session_{}_{}",
                label,
                Uuid::new_v4()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn make_session(id: &str, title: &str, updated_at: &str, turns: Vec<Value>) -> StoredSession {
        StoredSession {
            id: id.to_string(),
            title: title.to_string(),
            turns,
            checkpoint: None,
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: updated_at.to_string(),
        }
    }

    #[test]
    fn isolates_sessions_per_workspace_and_scratch() {
        let sessions_dir = TempDir::new("isolation");
        let repo_a = TempDir::new("repo_a");
        let repo_b = TempDir::new("repo_b");

        let s_a = make_session("sess-a", "Repo A Task", "2026-01-02T10:00:00Z", vec![]);
        let s_b = make_session("sess-b", "Repo B Task", "2026-01-02T11:00:00Z", vec![]);
        let s_scratch = make_session("sess-s", "Scratch Task", "2026-01-02T12:00:00Z", vec![]);

        save_session_in_dir(&sessions_dir.path, Some(&repo_a.path), s_a).expect("save repo_a");
        save_session_in_dir(&sessions_dir.path, Some(&repo_b.path), s_b).expect("save repo_b");
        save_session_in_dir(&sessions_dir.path, None, s_scratch).expect("save scratch");

        let snap_a =
            list_sessions_in_dir(&sessions_dir.path, Some(&repo_a.path)).expect("list repo_a");
        assert_eq!(snap_a.sessions.len(), 1);
        assert_eq!(snap_a.sessions[0].id, "sess-a");
        assert_eq!(
            snap_a.active_session.as_ref().map(|s| s.id.as_str()),
            Some("sess-a")
        );

        let snap_b =
            list_sessions_in_dir(&sessions_dir.path, Some(&repo_b.path)).expect("list repo_b");
        assert_eq!(snap_b.sessions.len(), 1);
        assert_eq!(snap_b.sessions[0].id, "sess-b");

        let snap_scratch = list_sessions_in_dir(&sessions_dir.path, None).expect("list scratch");
        assert_eq!(snap_scratch.sessions.len(), 1);
        assert_eq!(snap_scratch.sessions[0].id, "sess-s");
        assert!(sessions_dir.path.join("scratch.json").exists());
    }

    #[test]
    fn upserts_orders_descending_and_enforces_cap() {
        let sessions_dir = TempDir::new("cap_order");
        let repo = TempDir::new("repo");

        for i in 0..15 {
            let ts = format!("2026-01-{:02}T00:00:00Z", i + 1);
            let session = make_session(
                &format!("sess-{:02}", i),
                &format!("Task {}", i),
                &ts,
                vec![],
            );
            save_session_in_dir(&sessions_dir.path, Some(&repo.path), session)
                .expect("save session");
        }

        let snap = list_sessions_in_dir(&sessions_dir.path, Some(&repo.path)).expect("list");
        assert_eq!(snap.sessions.len(), MAX_SESSIONS_PER_WORKSPACE);
        assert_eq!(snap.sessions[0].id, "sess-14");
        assert_eq!(snap.sessions[11].id, "sess-03");

        // Upsert an existing session with a newer timestamp and checkpoint
        let mut updated = make_session(
            "sess-05",
            "Updated Task 5",
            "2026-02-01T00:00:00Z",
            vec![json!({"id": "t1"}), json!({"id": "t2"})],
        );
        updated.checkpoint = Some(ConversationCheckpoint {
            summary: "Compacted turn 1".to_string(),
            compacted_turn_count: 1,
            compacted_through_turn_id: "t1".to_string(),
            updated_at: "2026-02-01T00:00:00Z".to_string(),
        });

        let after_upsert =
            save_session_in_dir(&sessions_dir.path, Some(&repo.path), updated).expect("upsert");
        assert_eq!(after_upsert.sessions.len(), MAX_SESSIONS_PER_WORKSPACE);
        assert_eq!(after_upsert.sessions[0].id, "sess-05");
        assert_eq!(after_upsert.sessions[0].title, "Updated Task 5");
        assert_eq!(after_upsert.sessions[0].turn_count, 2);
        assert!(after_upsert.sessions[0].has_checkpoint);
        assert_eq!(
            after_upsert.active_session.as_ref().map(|s| s.id.as_str()),
            Some("sess-05")
        );
    }

    #[test]
    fn truncates_oversized_tool_outputs_on_save() {
        let sessions_dir = TempDir::new("truncate");
        let repo = TempDir::new("repo");

        let huge_output = "a".repeat(MAX_TOOL_OUTPUT_CHARS_IN_SESSION + 2500);
        let small_output = "ok".to_string();
        let turns = vec![json!({
            "id": "turn-1",
            "toolCalls": [
                {
                    "id": "tc-1",
                    "name": "read_file",
                    "output": huge_output,
                },
                {
                    "id": "tc-2",
                    "name": "list_dir",
                    "output": small_output,
                }
            ]
        })];

        let session = make_session(
            "sess-trunc",
            "Big Tool Output",
            "2026-01-01T00:00:00Z",
            turns,
        );
        let snap =
            save_session_in_dir(&sessions_dir.path, Some(&repo.path), session).expect("save");
        let saved = snap.active_session.expect("active session");
        let tool_calls = saved.turns[0]["toolCalls"].as_array().expect("toolCalls");

        let bounded = tool_calls[0]["output"].as_str().expect("string output");
        assert!(bounded.chars().count() <= MAX_TOOL_OUTPUT_CHARS_IN_SESSION);
        assert!(bounded.ends_with("...[truncated]"));
        assert_eq!(tool_calls[1]["output"].as_str(), Some("ok"));
    }

    #[test]
    fn loads_and_deletes_sessions_by_id() {
        let sessions_dir = TempDir::new("load_delete");
        let repo = TempDir::new("repo");

        save_session_in_dir(
            &sessions_dir.path,
            Some(&repo.path),
            make_session("s1", "First", "2026-01-01T00:00:00Z", vec![]),
        )
        .expect("save s1");
        save_session_in_dir(
            &sessions_dir.path,
            Some(&repo.path),
            make_session("s2", "Second", "2026-01-02T00:00:00Z", vec![]),
        )
        .expect("save s2");

        let loaded = load_session_in_dir(&sessions_dir.path, Some(&repo.path), "s1")
            .expect("load s1")
            .expect("s1 exists");
        assert_eq!(loaded.title, "First");

        let missing =
            load_session_in_dir(&sessions_dir.path, Some(&repo.path), "nope").expect("load nope");
        assert!(missing.is_none());

        let after_delete =
            delete_session_in_dir(&sessions_dir.path, Some(&repo.path), "s2").expect("delete s2");
        assert_eq!(after_delete.sessions.len(), 1);
        assert_eq!(after_delete.sessions[0].id, "s1");
        assert_eq!(
            after_delete.active_session.as_ref().map(|s| s.id.as_str()),
            Some("s1")
        );

        let after_delete_last =
            delete_session_in_dir(&sessions_dir.path, Some(&repo.path), "s1").expect("delete s1");
        assert!(after_delete_last.sessions.is_empty());
        assert!(after_delete_last.active_session.is_none());
    }

    #[test]
    fn rejects_empty_session_id() {
        let sessions_dir = TempDir::new("empty_id");
        let invalid = make_session("   ", "Empty ID", "2026-01-01T00:00:00Z", vec![]);
        assert!(save_session_in_dir(&sessions_dir.path, None, invalid).is_err());
    }
}
