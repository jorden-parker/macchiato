use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use tauri::State;
use walkdir::WalkDir;

use crate::state::AppState;

const IGNORED_DIRECTORY_NAMES: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".astro",
    ".venv",
    "venv",
    "__pycache__",
    ".turbo",
    ".cache",
    "coverage",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileTreeEntry {
    pub name: String,
    pub relative_path: String,
    pub is_directory: bool,
    pub children: Vec<FileTreeEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectStackReport {
    pub workspace_path: String,
    pub project_name: String,
    pub languages: Vec<String>,
    pub frameworks: Vec<String>,
    pub styling_and_ui: Vec<String>,
    pub test_runners: Vec<String>,
    pub package_manager: Option<String>,
    pub scripts: BTreeMap<String, String>,
    pub recommended_playbooks: Vec<String>,
}

pub fn get_active_workspace_root(state: &State<'_, AppState>) -> Result<PathBuf, String> {
    let guard = state
        .workspace_root
        .lock()
        .map_err(|_| "Workspace lock poisoned".to_string())?;
    guard
        .clone()
        .ok_or_else(|| "No workspace is currently open".to_string())
}

pub fn resolve_safe_workspace_path(root: &Path, relative_path: &str) -> Result<PathBuf, String> {
    let trimmed = relative_path.trim().trim_start_matches('/');
    let requested = Path::new(trimmed);
    for component in requested.components() {
        if matches!(
            component,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        ) {
            return Err(format!(
                "Path escapes workspace boundary: {}",
                relative_path
            ));
        }
    }

    let candidate = if trimmed.is_empty() || trimmed == "." {
        root.to_path_buf()
    } else {
        root.join(requested)
    };

    let canonical_root = root
        .canonicalize()
        .map_err(|err| format!("Failed to resolve workspace root: {}", err))?;

    if candidate.exists() {
        let canonical_target = candidate
            .canonicalize()
            .map_err(|err| format!("Failed to resolve path {}: {}", relative_path, err))?;
        if !canonical_target.starts_with(&canonical_root) {
            return Err(format!(
                "Path escapes workspace boundary: {}",
                relative_path
            ));
        }
        Ok(canonical_target)
    } else {
        Ok(canonical_root.join(requested))
    }
}

pub fn is_ignored_directory(name: &str) -> bool {
    IGNORED_DIRECTORY_NAMES.contains(&name)
}

#[tauri::command]
pub fn set_workspace_path(
    path: String,
    state: State<'_, AppState>,
) -> Result<ProjectStackReport, String> {
    let resolved = PathBuf::from(&path)
        .canonicalize()
        .map_err(|err| format!("Invalid workspace directory '{}': {}", path, err))?;

    if !resolved.is_dir() {
        return Err(format!("Path is not a directory: {}", path));
    }

    {
        let mut guard = state
            .workspace_root
            .lock()
            .map_err(|_| "Workspace lock poisoned".to_string())?;
        *guard = Some(resolved.clone());
    }

    Ok(inspect_project_stack(&resolved))
}

#[tauri::command]
pub fn get_workspace_stack(state: State<'_, AppState>) -> Result<ProjectStackReport, String> {
    let root = get_active_workspace_root(&state)?;
    Ok(inspect_project_stack(&root))
}

#[tauri::command]
pub fn list_workspace_tree(
    max_depth: Option<usize>,
    state: State<'_, AppState>,
) -> Result<Vec<FileTreeEntry>, String> {
    let root = get_active_workspace_root(&state)?;
    let depth_limit = max_depth.unwrap_or(5);
    build_directory_entries(&root, &root, 0, depth_limit)
}

fn build_directory_entries(
    root: &Path,
    current_dir: &Path,
    depth: usize,
    depth_limit: usize,
) -> Result<Vec<FileTreeEntry>, String> {
    if depth >= depth_limit {
        return Ok(Vec::new());
    }

    let read_dir =
        fs::read_dir(current_dir).map_err(|err| format!("Failed to read directory: {}", err))?;

    let mut entries = Vec::new();
    for entry_result in read_dir {
        let Ok(entry) = entry_result else { continue };
        let file_name = entry.file_name().to_string_lossy().to_string();
        if file_name.starts_with('.') && file_name != ".env.example" {
            continue;
        }
        let path = entry.path();
        let is_directory = path.is_dir();
        if is_directory && is_ignored_directory(&file_name) {
            continue;
        }

        let relative_path = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");

        let children = if is_directory {
            build_directory_entries(root, &path, depth + 1, depth_limit).unwrap_or_default()
        } else {
            Vec::new()
        };

        entries.push(FileTreeEntry {
            name: file_name,
            relative_path,
            is_directory,
            children,
        });
    }

    entries.sort_by(|left, right| {
        right
            .is_directory
            .cmp(&left.is_directory)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
    });

    Ok(entries)
}

pub fn inspect_project_stack(root: &Path) -> ProjectStackReport {
    let project_name = root
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| "Workspace".to_string());

    let mut languages = Vec::new();
    let mut frameworks = Vec::new();
    let mut styling_and_ui = Vec::new();
    let mut test_runners = Vec::new();
    let mut scripts = BTreeMap::new();
    let mut recommended_playbooks = vec!["clean-code".to_string()];

    let package_manager = detect_package_manager(root);

    let package_json_path = root.join("package.json");
    if let Ok(raw_json) = fs::read_to_string(&package_json_path) {
        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw_json) {
            push_unique(&mut languages, "JavaScript");
            if root.join("tsconfig.json").exists() || has_dependency(&parsed, "typescript") {
                push_unique(&mut languages, "TypeScript");
            }

            if has_dependency(&parsed, "next") {
                push_unique(&mut frameworks, "Next.js");
            }
            if has_dependency(&parsed, "react") {
                push_unique(&mut frameworks, "React");
            }
            if has_dependency(&parsed, "vue") || has_dependency(&parsed, "nuxt") {
                push_unique(&mut frameworks, "Vue / Nuxt");
            }
            if has_dependency(&parsed, "svelte") || has_dependency(&parsed, "@sveltejs/kit") {
                push_unique(&mut frameworks, "Svelte");
            }
            if has_dependency(&parsed, "astro") {
                push_unique(&mut frameworks, "Astro");
            }
            if has_dependency(&parsed, "express")
                || has_dependency(&parsed, "fastify")
                || has_dependency(&parsed, "hono")
            {
                push_unique(&mut frameworks, "Node API");
                push_unique(&mut recommended_playbooks, "backend");
            }
            if has_dependency(&parsed, "prisma") || has_dependency(&parsed, "drizzle-orm") {
                push_unique(&mut frameworks, "SQL ORM");
                push_unique(&mut recommended_playbooks, "backend");
            }

            if has_dependency(&parsed, "tailwindcss") {
                push_unique(&mut styling_and_ui, "Tailwind CSS");
            }
            if root.join("components.json").exists()
                || has_dependency(&parsed, "class-variance-authority")
                || has_dependency(&parsed, "@radix-ui/react-slot")
            {
                push_unique(&mut styling_and_ui, "shadcn/ui");
            }

            if has_dependency(&parsed, "vitest") {
                push_unique(&mut test_runners, "Vitest");
            }
            if has_dependency(&parsed, "jest") {
                push_unique(&mut test_runners, "Jest");
            }
            if has_dependency(&parsed, "@playwright/test") {
                push_unique(&mut test_runners, "Playwright");
            }

            if let Some(script_map) = parsed.get("scripts").and_then(|value| value.as_object()) {
                for (key, value) in script_map {
                    if let Some(command) = value.as_str() {
                        scripts.insert(key.clone(), command.to_string());
                    }
                }
            }

            if !frameworks.is_empty() || !styling_and_ui.is_empty() {
                push_unique(&mut recommended_playbooks, "frontend");
            }
        }
    }

    if root.join("Cargo.toml").exists() || root.join("src-tauri/Cargo.toml").exists() {
        push_unique(&mut languages, "Rust");
        push_unique(&mut test_runners, "cargo test");
        push_unique(&mut recommended_playbooks, "backend");
    }
    if root.join("pyproject.toml").exists() || root.join("requirements.txt").exists() {
        push_unique(&mut languages, "Python");
        push_unique(&mut test_runners, "pytest");
        push_unique(&mut recommended_playbooks, "backend");
    }
    if root.join("go.mod").exists() {
        push_unique(&mut languages, "Go");
        push_unique(&mut test_runners, "go test");
        push_unique(&mut recommended_playbooks, "backend");
    }
    if !test_runners.is_empty() {
        push_unique(&mut recommended_playbooks, "tdd");
    }

    if languages.is_empty() {
        let mut saw_html = false;
        for entry in WalkDir::new(root).max_depth(2).into_iter().flatten() {
            if entry.path().extension().and_then(|ext| ext.to_str()) == Some("html") {
                saw_html = true;
                break;
            }
        }
        if saw_html {
            push_unique(&mut languages, "HTML/CSS");
            push_unique(&mut recommended_playbooks, "frontend");
        }
    }

    ProjectStackReport {
        workspace_path: root.to_string_lossy().to_string(),
        project_name,
        languages,
        frameworks,
        styling_and_ui,
        test_runners,
        package_manager,
        scripts,
        recommended_playbooks,
    }
}

fn detect_package_manager(root: &Path) -> Option<String> {
    if root.join("pnpm-lock.yaml").exists() {
        Some("pnpm".to_string())
    } else if root.join("bun.lockb").exists() || root.join("bun.lock").exists() {
        Some("bun".to_string())
    } else if root.join("yarn.lock").exists() {
        Some("yarn".to_string())
    } else if root.join("package-lock.json").exists() || root.join("package.json").exists() {
        Some("npm".to_string())
    } else {
        None
    }
}

fn has_dependency(package_json: &serde_json::Value, name: &str) -> bool {
    let in_deps = package_json
        .get("dependencies")
        .and_then(|value| value.get(name))
        .is_some();
    let in_dev_deps = package_json
        .get("devDependencies")
        .and_then(|value| value.get(name))
        .is_some();
    in_deps || in_dev_deps
}

fn push_unique(collection: &mut Vec<String>, item: &str) {
    if !collection.iter().any(|existing| existing == item) {
        collection.push(item.to_string());
    }
}
