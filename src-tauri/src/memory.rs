use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

use crate::security::contains_secret_pattern;
use crate::state::AppState;

const MAX_GLOBAL_MEMORIES: usize = 30;
const MAX_PROJECT_MEMORIES: usize = 50;
const MAX_MEMORY_CONTENT_CHARS: usize = 280;
const MAX_TAGS_PER_MEMORY: usize = 8;

const VALID_SCOPES: &[&str] = &["project", "global"];
const VALID_CATEGORIES: &[&str] = &[
    "architecture",
    "convention",
    "preference",
    "command",
    "gotcha",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEntry {
    pub id: String,
    pub scope: String,
    pub category: String,
    pub content: String,
    pub tags: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySnapshot {
    pub global: Vec<MemoryEntry>,
    pub project: Vec<MemoryEntry>,
    pub workspace_key: Option<String>,
}

pub fn workspace_memory_key(workspace_root: &Path) -> String {
    let canonical = workspace_root
        .canonicalize()
        .unwrap_or_else(|_| workspace_root.to_path_buf());
    let path_str = canonical.to_string_lossy();
    fnv1a_64_hex(path_str.as_bytes())
}

fn fnv1a_64_hex(bytes: &[u8]) -> String {
    const FNV_OFFSET_BASIS: u64 = 0xcbf29ce484222325;
    const FNV_PRIME: u64 = 0x100000001b3;
    let mut hash = FNV_OFFSET_BASIS;
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    format!("{:016x}", hash)
}

fn resolve_memory_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| path.join("memory"))
        .map_err(|err| format!("Failed to resolve app data directory: {}", err))
}

fn optional_workspace_root(state: &State<'_, AppState>) -> Result<Option<PathBuf>, String> {
    state
        .workspace_root
        .lock()
        .map(|guard| guard.clone())
        .map_err(|_| "Workspace lock poisoned".to_string())
}

fn validate_scope(scope: &str) -> Result<String, String> {
    let normalized = scope.trim().to_lowercase();
    if VALID_SCOPES.contains(&normalized.as_str()) {
        Ok(normalized)
    } else {
        Err(format!(
            "Invalid memory scope '{}'. Expected 'project' or 'global'.",
            scope
        ))
    }
}

fn validate_category(category: &str) -> Result<String, String> {
    let normalized = category.trim().to_lowercase();
    if VALID_CATEGORIES.contains(&normalized.as_str()) {
        Ok(normalized)
    } else {
        Err(format!(
            "Invalid memory category '{}'. Expected one of: architecture, convention, preference, command, gotcha.",
            category
        ))
    }
}

fn validate_content(content: &str) -> Result<String, String> {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return Err("Memory content must not be empty.".to_string());
    }
    let char_count = trimmed.chars().count();
    if char_count > MAX_MEMORY_CONTENT_CHARS {
        return Err(format!(
            "Memory content exceeds {} characters (got {}). Keep memories concise.",
            MAX_MEMORY_CONTENT_CHARS, char_count
        ));
    }
    if contains_secret_pattern(trimmed) {
        return Err(
            "Security guardrail: refusing to save memory that appears to contain a secret, token, or private key."
                .to_string(),
        );
    }
    Ok(trimmed.to_string())
}

fn normalize_tags(tags: Option<Vec<String>>) -> Vec<String> {
    let mut normalized = Vec::new();
    if let Some(raw_tags) = tags {
        for tag in raw_tags {
            let clean = tag.trim().to_lowercase();
            if clean.is_empty() {
                continue;
            }
            if !normalized.iter().any(|existing| existing == &clean) {
                normalized.push(clean);
                if normalized.len() >= MAX_TAGS_PER_MEMORY {
                    break;
                }
            }
        }
    }
    normalized
}

fn normalize_for_dedup(content: &str) -> String {
    content
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn store_path_for_scope(
    base_dir: &Path,
    workspace_root: Option<&Path>,
    scope: &str,
) -> Result<PathBuf, String> {
    match scope {
        "global" => Ok(base_dir.join("global.json")),
        "project" => {
            let root = workspace_root.ok_or_else(|| {
                "No workspace is currently open; cannot access project-scoped memories.".to_string()
            })?;
            let key = workspace_memory_key(root);
            Ok(base_dir.join("repos").join(format!("{}.json", key)))
        }
        other => Err(format!("Unsupported memory scope '{}'", other)),
    }
}

fn read_entries_from_file(path: &Path) -> Result<Vec<MemoryEntry>, String> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(path)
        .map_err(|err| format!("Failed to read memory store '{}': {}", path.display(), err))?;
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str::<Vec<MemoryEntry>>(&raw)
        .map_err(|err| format!("Failed to parse memory store '{}': {}", path.display(), err))
}

fn write_entries_atomically(path: &Path, entries: &[MemoryEntry]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| {
            format!(
                "Failed to create memory directory '{}': {}",
                parent.display(),
                err
            )
        })?;
    }

    let serialized = serde_json::to_string_pretty(entries)
        .map_err(|err| format!("Failed to serialize memories: {}", err))?;

    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("memory.json");
    let tmp_path = path.with_file_name(format!(".{}.{}.tmp", file_name, Uuid::new_v4()));

    fs::write(&tmp_path, serialized).map_err(|err| {
        format!(
            "Failed to write temporary memory file '{}': {}",
            tmp_path.display(),
            err
        )
    })?;

    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed to commit memory file '{}': {}",
            path.display(),
            err
        ));
    }

    Ok(())
}

pub fn list_memories_in_dir(
    base_dir: &Path,
    workspace_root: Option<&Path>,
) -> Result<MemorySnapshot, String> {
    let global_path = store_path_for_scope(base_dir, workspace_root, "global")?;
    let mut global = read_entries_from_file(&global_path)?;
    global.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));

    let (project, workspace_key) = if let Some(root) = workspace_root {
        let key = workspace_memory_key(root);
        let project_path = store_path_for_scope(base_dir, Some(root), "project")?;
        let mut entries = read_entries_from_file(&project_path)?;
        entries.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        (entries, Some(key))
    } else {
        (Vec::new(), None)
    };

    Ok(MemorySnapshot {
        global,
        project,
        workspace_key,
    })
}

pub fn save_memory_in_dir(
    base_dir: &Path,
    workspace_root: Option<&Path>,
    scope: &str,
    category: &str,
    content: &str,
    tags: Option<Vec<String>>,
) -> Result<MemoryEntry, String> {
    let valid_scope = validate_scope(scope)?;
    let valid_category = validate_category(category)?;
    let valid_content = validate_content(content)?;
    let normalized_tags = normalize_tags(tags);
    let store_path = store_path_for_scope(base_dir, workspace_root, &valid_scope)?;

    let mut entries = read_entries_from_file(&store_path)?;
    let normalized_candidate = normalize_for_dedup(&valid_content);
    let now = Utc::now().to_rfc3339();

    if let Some(existing) = entries
        .iter_mut()
        .find(|entry| normalize_for_dedup(&entry.content) == normalized_candidate)
    {
        existing.category = valid_category;
        existing.content = valid_content;
        existing.updated_at = now;

        for tag in normalized_tags {
            if !existing.tags.iter().any(|current| current == &tag) {
                if existing.tags.len() >= MAX_TAGS_PER_MEMORY {
                    break;
                }
                existing.tags.push(tag);
            }
        }

        let updated = existing.clone();
        entries.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        write_entries_atomically(&store_path, &entries)?;
        return Ok(updated);
    }

    let cap = if valid_scope == "global" {
        MAX_GLOBAL_MEMORIES
    } else {
        MAX_PROJECT_MEMORIES
    };

    if entries.len() >= cap {
        entries.sort_by(|a, b| a.updated_at.cmp(&b.updated_at));
        let remove_count = entries.len() + 1 - cap;
        entries.drain(..remove_count);
    }

    let new_entry = MemoryEntry {
        id: Uuid::new_v4().to_string(),
        scope: valid_scope,
        category: valid_category,
        content: valid_content,
        tags: normalized_tags,
        created_at: now.clone(),
        updated_at: now,
    };

    entries.push(new_entry.clone());
    entries.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    write_entries_atomically(&store_path, &entries)?;

    Ok(new_entry)
}

pub fn delete_memory_in_dir(
    base_dir: &Path,
    workspace_root: Option<&Path>,
    id: &str,
    scope: &str,
) -> Result<bool, String> {
    let valid_scope = validate_scope(scope)?;
    let store_path = store_path_for_scope(base_dir, workspace_root, &valid_scope)?;
    let mut entries = read_entries_from_file(&store_path)?;
    let before_len = entries.len();
    entries.retain(|entry| entry.id != id);
    if entries.len() == before_len {
        return Ok(false);
    }
    write_entries_atomically(&store_path, &entries)?;
    Ok(true)
}

pub fn search_memories_in_dir(
    base_dir: &Path,
    workspace_root: Option<&Path>,
    query: &str,
) -> Result<Vec<MemoryEntry>, String> {
    let snapshot = list_memories_in_dir(base_dir, workspace_root)?;
    let mut combined = Vec::with_capacity(snapshot.project.len() + snapshot.global.len());
    combined.extend(snapshot.project);
    combined.extend(snapshot.global);

    let trimmed = query.trim().to_lowercase();
    if trimmed.is_empty() {
        combined.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        return Ok(combined);
    }

    let tokens: Vec<&str> = trimmed.split_whitespace().collect();
    let mut scored: Vec<(usize, MemoryEntry)> = combined
        .into_iter()
        .filter_map(|entry| {
            let haystack_content = entry.content.to_lowercase();
            let haystack_category = entry.category.to_lowercase();
            let haystack_tags = entry.tags.join(" ").to_lowercase();
            let haystack_scope = entry.scope.to_lowercase();

            let mut score = 0usize;
            if haystack_content.contains(&trimmed) {
                score += 4;
            }
            for token in &tokens {
                if haystack_content.contains(token) {
                    score += 2;
                }
                if haystack_tags.contains(token) {
                    score += 2;
                }
                if haystack_category.contains(token) || haystack_scope.contains(token) {
                    score += 1;
                }
            }

            if score > 0 {
                Some((score, entry))
            } else {
                None
            }
        })
        .collect();

    scored.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.updated_at.cmp(&a.1.updated_at))
    });

    Ok(scored.into_iter().map(|(_, entry)| entry).collect())
}

#[tauri::command]
pub fn list_memories(app: AppHandle, state: State<'_, AppState>) -> Result<MemorySnapshot, String> {
    let base_dir = resolve_memory_dir(&app)?;
    let workspace_root = optional_workspace_root(&state)?;
    list_memories_in_dir(&base_dir, workspace_root.as_deref())
}

#[tauri::command]
pub fn save_memory(
    scope: String,
    category: String,
    content: String,
    tags: Option<Vec<String>>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<MemoryEntry, String> {
    let base_dir = resolve_memory_dir(&app)?;
    let workspace_root = optional_workspace_root(&state)?;
    save_memory_in_dir(
        &base_dir,
        workspace_root.as_deref(),
        &scope,
        &category,
        &content,
        tags,
    )
}

#[tauri::command]
pub fn delete_memory(
    id: String,
    scope: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let base_dir = resolve_memory_dir(&app)?;
    let workspace_root = optional_workspace_root(&state)?;
    delete_memory_in_dir(&base_dir, workspace_root.as_deref(), &id, &scope)
}

#[tauri::command]
pub fn search_memories(
    query: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<MemoryEntry>, String> {
    let base_dir = resolve_memory_dir(&app)?;
    let workspace_root = optional_workspace_root(&state)?;
    search_memories_in_dir(&base_dir, workspace_root.as_deref(), &query)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let path =
                std::env::temp_dir().join(format!("macchiato_mem_{}_{}", label, Uuid::new_v4()));
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn persists_and_isolates_per_repo_memories() {
        let mem_dir = TempDir::new("store");
        let repo_a = TempDir::new("repo_a");
        let repo_b = TempDir::new("repo_b");

        let global_entry = save_memory_in_dir(
            &mem_dir.path,
            Some(&repo_a.path),
            "global",
            "preference",
            "Prefer concise diffs without unrelated refactors.",
            Some(vec!["style".to_string()]),
        )
        .expect("save global memory");

        let repo_a_entry = save_memory_in_dir(
            &mem_dir.path,
            Some(&repo_a.path),
            "project",
            "command",
            "Run pnpm test:unit before committing.",
            Some(vec!["testing".to_string()]),
        )
        .expect("save repo_a memory");

        let repo_b_entry = save_memory_in_dir(
            &mem_dir.path,
            Some(&repo_b.path),
            "project",
            "architecture",
            "Backend uses axum routers in src/routes.",
            None,
        )
        .expect("save repo_b memory");

        let snap_a = list_memories_in_dir(&mem_dir.path, Some(&repo_a.path)).expect("list repo_a");
        assert_eq!(snap_a.global, vec![global_entry.clone()]);
        assert_eq!(snap_a.project, vec![repo_a_entry]);
        assert_eq!(
            snap_a.workspace_key.as_deref(),
            Some(workspace_memory_key(&repo_a.path).as_str())
        );

        let snap_b = list_memories_in_dir(&mem_dir.path, Some(&repo_b.path)).expect("list repo_b");
        assert_eq!(snap_b.global, vec![global_entry]);
        assert_eq!(snap_b.project, vec![repo_b_entry]);
        assert_ne!(snap_a.workspace_key, snap_b.workspace_key);
    }

    #[test]
    fn deduplicates_normalized_content_and_updates_metadata() {
        let mem_dir = TempDir::new("dedup");
        let repo = TempDir::new("repo");

        let first = save_memory_in_dir(
            &mem_dir.path,
            Some(&repo.path),
            "project",
            "convention",
            "  Use   Tailwind v4 CSS variables  ",
            Some(vec!["tailwind".to_string()]),
        )
        .expect("save first");

        let second = save_memory_in_dir(
            &mem_dir.path,
            Some(&repo.path),
            "project",
            "architecture",
            "use tailwind v4 css variables",
            Some(vec!["css".to_string(), "tailwind".to_string()]),
        )
        .expect("save duplicate");

        assert_eq!(first.id, second.id);
        assert_eq!(second.category, "architecture");
        assert_eq!(second.tags, vec!["tailwind", "css"]);

        let snap = list_memories_in_dir(&mem_dir.path, Some(&repo.path)).expect("list");
        assert_eq!(snap.project.len(), 1);
    }

    #[test]
    fn enforces_caps_validation_and_secret_rejection() {
        let mem_dir = TempDir::new("validation");
        let repo = TempDir::new("repo");

        assert!(save_memory_in_dir(
            &mem_dir.path,
            Some(&repo.path),
            "invalid",
            "gotcha",
            "Valid note",
            None,
        )
        .is_err());

        assert!(save_memory_in_dir(
            &mem_dir.path,
            Some(&repo.path),
            "global",
            "invalid_cat",
            "Valid note",
            None,
        )
        .is_err());

        assert!(save_memory_in_dir(
            &mem_dir.path,
            Some(&repo.path),
            "global",
            "gotcha",
            "   ",
            None,
        )
        .is_err());

        let too_long = "x".repeat(281);
        assert!(save_memory_in_dir(
            &mem_dir.path,
            Some(&repo.path),
            "global",
            "gotcha",
            &too_long,
            None,
        )
        .is_err());

        assert!(save_memory_in_dir(
            &mem_dir.path,
            Some(&repo.path),
            "project",
            "gotcha",
            "Use token sk-1234567890abcdef1234 for tests",
            None,
        )
        .is_err());

        assert!(save_memory_in_dir(
            &mem_dir.path,
            Some(&repo.path),
            "global",
            "gotcha",
            "password=mysecretpassword123",
            None,
        )
        .is_err());

        assert!(save_memory_in_dir(
            &mem_dir.path,
            None,
            "project",
            "gotcha",
            "Project note without open workspace",
            None,
        )
        .is_err());

        for idx in 0..35 {
            save_memory_in_dir(
                &mem_dir.path,
                None,
                "global",
                "preference",
                &format!("Global rule {}", idx),
                None,
            )
            .expect("save global rule");
        }
        let snap = list_memories_in_dir(&mem_dir.path, None).expect("list global");
        assert_eq!(snap.global.len(), MAX_GLOBAL_MEMORIES);
    }

    #[test]
    fn searches_and_deletes_memories() {
        let mem_dir = TempDir::new("search_delete");
        let repo = TempDir::new("repo");

        let e1 = save_memory_in_dir(
            &mem_dir.path,
            Some(&repo.path),
            "project",
            "command",
            "Run cargo test --offline for Rust checks",
            Some(vec!["rust".to_string(), "tests".to_string()]),
        )
        .expect("save e1");

        save_memory_in_dir(
            &mem_dir.path,
            Some(&repo.path),
            "global",
            "preference",
            "Keep shadcn components in src/ui",
            Some(vec!["ui".to_string()]),
        )
        .expect("save e2");

        let results = search_memories_in_dir(&mem_dir.path, Some(&repo.path), "cargo offline")
            .expect("search");
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].id, e1.id);

        let all =
            search_memories_in_dir(&mem_dir.path, Some(&repo.path), "").expect("search empty");
        assert_eq!(all.len(), 2);

        let deleted = delete_memory_in_dir(&mem_dir.path, Some(&repo.path), &e1.id, "project")
            .expect("delete");
        assert!(deleted);

        let deleted_again =
            delete_memory_in_dir(&mem_dir.path, Some(&repo.path), &e1.id, "project")
                .expect("delete");
        assert!(!deleted_again);
    }
}
