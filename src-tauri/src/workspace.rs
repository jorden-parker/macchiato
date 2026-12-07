use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;
use tauri::State;
use walkdir::WalkDir;

use crate::security::assert_file_access_allowed;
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

const DEFAULT_REPO_MAP_MAX_CHARS: usize = 1400;
const MAX_REPO_MAP_FILE_BYTES: u64 = 256 * 1024;
const MAX_PROJECT_RULES_CHARS: usize = 2200;

const KEY_FRAMEWORK_PACKAGES: &[&str] = &[
    "react",
    "react-dom",
    "next",
    "tailwindcss",
    "@tailwindcss/vite",
    "@tailwindcss/postcss",
    "typescript",
    "vite",
    "vue",
    "nuxt",
    "svelte",
    "@sveltejs/kit",
    "astro",
    "zod",
    "prisma",
    "drizzle-orm",
    "lucide-react",
    "vitest",
    "jest",
    "@playwright/test",
    "class-variance-authority",
    "@radix-ui/react-slot",
    "@base-ui-components/react",
    "@biomejs/biome",
    "eslint",
];

const PROJECT_RULE_FILES: &[&str] = &[
    "AGENTS.md",
    "CLAUDE.md",
    ".github/copilot-instructions.md",
    ".macchiato/rules.md",
    ".cursorrules",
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
pub struct ShadcnProjectInfo {
    pub style: Option<String>,
    pub rsc: Option<bool>,
    pub tsx: Option<bool>,
    pub base_color: Option<String>,
    pub icon_library: Option<String>,
    pub ui_alias: Option<String>,
    pub utils_alias: Option<String>,
    pub ui_dir: Option<String>,
    pub installed_components: Vec<String>,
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
    pub framework_versions: BTreeMap<String, String>,
    pub next_router: Option<String>,
    pub tailwind_version: Option<u8>,
    pub shadcn_config: Option<ShadcnProjectInfo>,
    pub project_rules: Option<String>,
    pub repo_map: String,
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

#[tauri::command]
pub fn get_workspace_repo_map(state: State<'_, AppState>) -> Result<String, String> {
    let root = get_active_workspace_root(&state)?;
    Ok(build_repo_map(&root, DEFAULT_REPO_MAP_MAX_CHARS))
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
    let mut framework_versions = BTreeMap::new();
    let mut next_router = None;

    let package_manager = detect_package_manager(root);

    let package_json_path = root.join("package.json");
    let parsed_package_json: Option<serde_json::Value> = fs::read_to_string(&package_json_path)
        .ok()
        .and_then(|raw_json| serde_json::from_str::<serde_json::Value>(&raw_json).ok());

    if let Some(parsed) = parsed_package_json.as_ref() {
        push_unique(&mut languages, "JavaScript");
        if root.join("tsconfig.json").exists() || has_dependency(parsed, "typescript") {
            push_unique(&mut languages, "TypeScript");
        }

        for package_name in KEY_FRAMEWORK_PACKAGES {
            if let Some(version) = get_dependency_version(parsed, package_name) {
                framework_versions.insert((*package_name).to_string(), version);
            }
        }

        if has_dependency(parsed, "next") {
            push_unique(&mut frameworks, "Next.js");
            next_router = detect_next_router(root);
        }
        if has_dependency(parsed, "react") {
            push_unique(&mut frameworks, "React");
        }
        if has_dependency(parsed, "vue") || has_dependency(parsed, "nuxt") {
            push_unique(&mut frameworks, "Vue / Nuxt");
        }
        if has_dependency(parsed, "svelte") || has_dependency(parsed, "@sveltejs/kit") {
            push_unique(&mut frameworks, "Svelte");
        }
        if has_dependency(parsed, "astro") {
            push_unique(&mut frameworks, "Astro");
        }
        if has_dependency(parsed, "express")
            || has_dependency(parsed, "fastify")
            || has_dependency(parsed, "hono")
        {
            push_unique(&mut frameworks, "Node API");
            push_unique(&mut recommended_playbooks, "backend");
        }
        if has_dependency(parsed, "prisma") || has_dependency(parsed, "drizzle-orm") {
            push_unique(&mut frameworks, "SQL ORM");
            push_unique(&mut recommended_playbooks, "backend");
        }

        if has_dependency(parsed, "tailwindcss")
            || has_dependency(parsed, "@tailwindcss/vite")
            || has_dependency(parsed, "@tailwindcss/postcss")
        {
            push_unique(&mut styling_and_ui, "Tailwind CSS");
        }
        if root.join("components.json").exists()
            || has_dependency(parsed, "class-variance-authority")
            || has_dependency(parsed, "@radix-ui/react-slot")
        {
            push_unique(&mut styling_and_ui, "shadcn/ui");
        }

        if has_dependency(parsed, "vitest") {
            push_unique(&mut test_runners, "Vitest");
        }
        if has_dependency(parsed, "jest") {
            push_unique(&mut test_runners, "Jest");
        }
        if has_dependency(parsed, "@playwright/test") {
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

    let tailwind_version = detect_tailwind_version(root, &framework_versions);
    if tailwind_version.is_some() {
        push_unique(&mut styling_and_ui, "Tailwind CSS");
    }

    let shadcn_config = detect_shadcn_config(root);
    if shadcn_config.is_some() {
        push_unique(&mut styling_and_ui, "shadcn/ui");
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

    let project_rules = load_project_rules(root);
    let repo_map = build_repo_map(root, DEFAULT_REPO_MAP_MAX_CHARS);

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
        framework_versions,
        next_router,
        tailwind_version,
        shadcn_config,
        project_rules,
        repo_map,
    }
}

pub fn resolve_shadcn_ui_dir(root: &Path) -> Option<PathBuf> {
    let mut alias_candidates = Vec::new();
    let mut has_explicit_mapping = false;

    if let Some(parsed) = read_components_json(root) {
        let ui_alias = parsed
            .get("aliases")
            .and_then(|a| a.get("ui"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| {
                parsed
                    .get("aliases")
                    .and_then(|a| a.get("components"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|c| format!("{}/ui", c.trim_end_matches('/')))
            });

        if let Some(alias) = ui_alias {
            let mapped = resolve_alias_from_tsconfig(root, &alias);
            if !mapped.is_empty() {
                has_explicit_mapping = true;
                alias_candidates.extend(mapped);
            } else if let Some(rest) = alias
                .strip_prefix("@/")
                .or_else(|| alias.strip_prefix("~/"))
            {
                let clean = rest.trim_start_matches('/');
                if !clean.is_empty() {
                    alias_candidates.push(root.join("src").join(clean));
                    alias_candidates.push(root.join(clean));
                }
            }
        }
    }

    if let Some(existing) = alias_candidates.iter().find(|path| path.is_dir()) {
        return Some(existing.clone());
    }

    for fallback in ["src/components/ui", "components/ui", "app/components/ui"] {
        let candidate = root.join(fallback);
        if candidate.is_dir() {
            return Some(candidate);
        }
    }

    if has_explicit_mapping {
        return alias_candidates.into_iter().next();
    }

    None
}

pub fn build_repo_map(root: &Path, max_chars: usize) -> String {
    if max_chars == 0 || !root.is_dir() {
        return String::new();
    }

    let mut items: Vec<(u8, String, String)> = Vec::new();

    let walker = WalkDir::new(root)
        .max_depth(4)
        .into_iter()
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            let name = entry.file_name().to_string_lossy();
            if name.starts_with('.') {
                return false;
            }
            if entry.file_type().is_dir() && is_ignored_directory(&name) {
                return false;
            }
            true
        });

    for entry in walker.flatten() {
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        let Ok(rel) = path.strip_prefix(root) else {
            continue;
        };
        let rel_path = rel.to_string_lossy().replace('\\', "/");
        if rel_path.is_empty() || assert_file_access_allowed(&rel_path).is_err() {
            continue;
        }

        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if metadata.len() > MAX_REPO_MAP_FILE_BYTES {
            continue;
        }

        let Ok(content) = fs::read_to_string(path) else {
            continue;
        };

        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(str::to_lowercase)
            .unwrap_or_default();
        let symbols = extract_public_symbols(&ext, &content);
        let priority = classify_repo_map_priority(&rel_path, !symbols.is_empty());
        if priority > 2 {
            continue;
        }

        let line = if symbols.is_empty() {
            rel_path.clone()
        } else {
            format!("{}: {}", rel_path, symbols.join(", "))
        };
        items.push((priority, rel_path, line));
    }

    items.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

    let mut output = String::new();
    for (_, _, line) in items {
        let added_len = if output.is_empty() {
            line.chars().count()
        } else {
            line.chars().count() + 1
        };
        let current_len = output.chars().count();
        if current_len + added_len > max_chars {
            if output.is_empty() {
                return truncate_chars(&line, max_chars);
            }
            break;
        }
        if !output.is_empty() {
            output.push('\n');
        }
        output.push_str(&line);
    }

    output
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
    get_dependency_version(package_json, name).is_some()
}

fn get_dependency_version(package_json: &serde_json::Value, name: &str) -> Option<String> {
    package_json
        .get("dependencies")
        .and_then(|value| value.get(name))
        .and_then(|value| value.as_str())
        .or_else(|| {
            package_json
                .get("devDependencies")
                .and_then(|value| value.get(name))
                .and_then(|value| value.as_str())
        })
        .map(String::from)
}

fn detect_next_router(root: &Path) -> Option<String> {
    let has_app = root.join("app").is_dir() || root.join("src/app").is_dir();
    let has_pages = root.join("pages").is_dir() || root.join("src/pages").is_dir();
    match (has_app, has_pages) {
        (true, true) => Some("hybrid".to_string()),
        (true, false) => Some("app".to_string()),
        (false, true) => Some("pages".to_string()),
        (false, false) => None,
    }
}

fn detect_tailwind_version(
    root: &Path,
    framework_versions: &BTreeMap<String, String>,
) -> Option<u8> {
    if framework_versions.contains_key("@tailwindcss/vite")
        || framework_versions.contains_key("@tailwindcss/postcss")
    {
        return Some(4);
    }

    if let Some(version) = framework_versions.get("tailwindcss") {
        let trimmed = version.trim();
        if trimmed.starts_with('4')
            || trimmed.starts_with("^4")
            || trimmed.starts_with("~4")
            || trimmed.starts_with(">=4")
        {
            return Some(4);
        }
    }

    if has_tailwind_v4_css_import(root) {
        return Some(4);
    }

    if framework_versions.contains_key("tailwindcss") {
        return Some(3);
    }

    None
}

fn has_tailwind_v4_css_import(root: &Path) -> bool {
    let walker = WalkDir::new(root)
        .max_depth(3)
        .into_iter()
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            let name = entry.file_name().to_string_lossy();
            if name.starts_with('.') {
                return false;
            }
            if entry.file_type().is_dir() && is_ignored_directory(&name) {
                return false;
            }
            true
        });

    for entry in walker.flatten() {
        if !entry.file_type().is_file() {
            continue;
        }
        if entry.path().extension().and_then(|e| e.to_str()) != Some("css") {
            continue;
        }
        if entry
            .metadata()
            .map(|m| m.len() > MAX_REPO_MAP_FILE_BYTES)
            .unwrap_or(true)
        {
            continue;
        }
        if let Ok(css) = fs::read_to_string(entry.path()) {
            if css.contains("@import \"tailwindcss\"")
                || css.contains("@import 'tailwindcss'")
                || css.contains("@import \"tailwindcss/")
                || css.contains("@import 'tailwindcss/")
            {
                return true;
            }
        }
    }

    false
}

fn read_components_json(root: &Path) -> Option<serde_json::Value> {
    let raw = fs::read_to_string(root.join("components.json")).ok()?;
    serde_json::from_str::<serde_json::Value>(&raw).ok()
}

fn detect_shadcn_config(root: &Path) -> Option<ShadcnProjectInfo> {
    let parsed = read_components_json(root)?;

    let style = parsed
        .get("style")
        .and_then(|v| v.as_str())
        .map(String::from);
    let rsc = parsed.get("rsc").and_then(|v| v.as_bool());
    let tsx = parsed.get("tsx").and_then(|v| v.as_bool());
    let base_color = parsed
        .get("tailwind")
        .and_then(|t| t.get("baseColor"))
        .and_then(|v| v.as_str())
        .map(String::from);
    let icon_library = parsed
        .get("iconLibrary")
        .and_then(|v| v.as_str())
        .map(String::from);
    let ui_alias = parsed
        .get("aliases")
        .and_then(|a| a.get("ui"))
        .and_then(|v| v.as_str())
        .map(String::from);
    let utils_alias = parsed
        .get("aliases")
        .and_then(|a| a.get("utils"))
        .and_then(|v| v.as_str())
        .map(String::from);

    let resolved_dir = resolve_shadcn_ui_dir(root);
    let ui_dir = resolved_dir.as_ref().map(|path| {
        path.strip_prefix(root)
            .unwrap_or(path)
            .to_string_lossy()
            .replace('\\', "/")
    });

    let mut installed_components = Vec::new();
    if let Some(dir) = resolved_dir.as_ref().filter(|p| p.is_dir()) {
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_file() {
                    continue;
                }
                let file_name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or_default();
                if file_name.ends_with(".d.ts") {
                    continue;
                }
                let ext = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .unwrap_or_default();
                if matches!(ext, "tsx" | "ts" | "jsx" | "js") {
                    if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                        push_unique(&mut installed_components, stem);
                    }
                }
            }
        }
        installed_components.sort();
    }

    Some(ShadcnProjectInfo {
        style,
        rsc,
        tsx,
        base_color,
        icon_library,
        ui_alias,
        utils_alias,
        ui_dir,
        installed_components,
    })
}

fn resolve_alias_from_tsconfig(root: &Path, alias: &str) -> Vec<PathBuf> {
    let mut resolved = Vec::new();
    for config_name in ["tsconfig.json", "jsconfig.json"] {
        let config_path = root.join(config_name);
        let Ok(raw) = fs::read_to_string(&config_path) else {
            continue;
        };
        let cleaned = strip_jsonc(&raw);
        let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&cleaned) else {
            continue;
        };
        let Some(compiler_options) = parsed.get("compilerOptions") else {
            continue;
        };

        let base_dir = match compiler_options.get("baseUrl").and_then(|v| v.as_str()) {
            Some(base_url) => {
                let trimmed = base_url.trim().trim_start_matches("./");
                if trimmed.is_empty() || trimmed == "." {
                    root.to_path_buf()
                } else {
                    root.join(trimmed)
                }
            }
            None => root.to_path_buf(),
        };

        let Some(paths) = compiler_options.get("paths").and_then(|v| v.as_object()) else {
            continue;
        };

        let mut best_match: Option<(usize, &serde_json::Value, String)> = None;
        for (pattern, targets) in paths {
            if let Some(star_idx) = pattern.find('*') {
                let prefix = &pattern[..star_idx];
                let suffix = &pattern[star_idx + 1..];
                if alias.starts_with(prefix)
                    && alias.ends_with(suffix)
                    && alias.len() >= prefix.len() + suffix.len()
                {
                    let captured = &alias[prefix.len()..alias.len() - suffix.len()];
                    let score = prefix.len() + suffix.len();
                    if best_match
                        .as_ref()
                        .map(|(best_score, _, _)| score > *best_score)
                        .unwrap_or(true)
                    {
                        best_match = Some((score, targets, captured.to_string()));
                    }
                }
            } else if pattern == alias {
                best_match = Some((usize::MAX, targets, String::new()));
                break;
            }
        }

        if let Some((_, targets_val, captured)) = best_match {
            if let Some(targets) = targets_val.as_array() {
                for target in targets {
                    let Some(target_str) = target.as_str() else {
                        continue;
                    };
                    let replaced = if target_str.contains('*') {
                        target_str.replacen('*', &captured, 1)
                    } else {
                        target_str.to_string()
                    };
                    let clean_rel = replaced.trim().trim_start_matches("./");
                    let candidate = normalize_lexical_path(&base_dir.join(clean_rel));
                    if candidate.starts_with(root) {
                        resolved.push(candidate);
                    }
                }
            }
        }

        if !resolved.is_empty() {
            break;
        }
    }
    resolved
}

fn normalize_lexical_path(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

fn strip_jsonc(input: &str) -> String {
    let mut without_comments = String::with_capacity(input.len());
    let chars: Vec<char> = input.chars().collect();
    let len = chars.len();
    let mut i = 0;
    let mut in_string = false;
    let mut escaped = false;

    while i < len {
        let ch = chars[i];
        if in_string {
            without_comments.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            i += 1;
            continue;
        }

        if ch == '"' {
            in_string = true;
            without_comments.push(ch);
            i += 1;
        } else if ch == '/' && i + 1 < len && chars[i + 1] == '/' {
            i += 2;
            while i < len && chars[i] != '\n' {
                i += 1;
            }
        } else if ch == '/' && i + 1 < len && chars[i + 1] == '*' {
            i += 2;
            while i + 1 < len && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i = (i + 2).min(len);
        } else {
            without_comments.push(ch);
            i += 1;
        }
    }

    // Strip trailing commas before '}' or ']' outside string literals.
    let no_comment_chars: Vec<char> = without_comments.chars().collect();
    let mut output = String::with_capacity(without_comments.len());
    let mut j = 0;
    in_string = false;
    escaped = false;

    while j < no_comment_chars.len() {
        let ch = no_comment_chars[j];
        if in_string {
            output.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            j += 1;
            continue;
        }

        if ch == '"' {
            in_string = true;
            output.push(ch);
            j += 1;
        } else if ch == ',' {
            let mut k = j + 1;
            while k < no_comment_chars.len() && no_comment_chars[k].is_whitespace() {
                k += 1;
            }
            if k < no_comment_chars.len()
                && (no_comment_chars[k] == '}' || no_comment_chars[k] == ']')
            {
                j += 1;
            } else {
                output.push(ch);
                j += 1;
            }
        } else {
            output.push(ch);
            j += 1;
        }
    }

    output
}

fn load_project_rules(root: &Path) -> Option<String> {
    for rel_path in PROJECT_RULE_FILES {
        if assert_file_access_allowed(rel_path).is_err() {
            continue;
        }
        let Ok(full_path) = resolve_safe_workspace_path(root, rel_path) else {
            continue;
        };
        if !full_path.is_file() {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&full_path) else {
            continue;
        };
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Some(truncate_chars(trimmed, MAX_PROJECT_RULES_CHARS));
        }
    }
    None
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    text.chars().take(max_chars).collect()
}

fn extract_public_symbols(ext: &str, content: &str) -> Vec<String> {
    static JS_RE: OnceLock<Regex> = OnceLock::new();
    static RUST_RE: OnceLock<Regex> = OnceLock::new();
    static PY_RE: OnceLock<Regex> = OnceLock::new();
    static GO_RE: OnceLock<Regex> = OnceLock::new();

    let mut symbols = Vec::new();
    match ext {
        "ts" | "tsx" | "js" | "jsx" | "mjs" | "mts" | "cjs" => {
            let re = JS_RE.get_or_init(|| {
                Regex::new(r"(?m)^[ \t]*export[ \t]+(?:default[ \t]+)?(?:async[ \t]+)?(?:function|const|class|interface|type|enum)[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)")
                    .expect("valid js export regex")
            });
            for cap in re.captures_iter(content) {
                if let Some(name) = cap.get(1) {
                    push_unique(&mut symbols, name.as_str());
                    if symbols.len() >= 6 {
                        break;
                    }
                }
            }
        }
        "rs" => {
            let re = RUST_RE.get_or_init(|| {
                Regex::new(r"(?m)^[ \t]*pub(?:\([^)]+\))?[ \t]+(?:async[ \t]+)?(?:fn|struct|enum|trait|type)[ \t]+([A-Za-z_][A-Za-z0-9_]*)")
                    .expect("valid rust pub regex")
            });
            for cap in re.captures_iter(content) {
                if let Some(name) = cap.get(1) {
                    push_unique(&mut symbols, name.as_str());
                    if symbols.len() >= 6 {
                        break;
                    }
                }
            }
        }
        "py" => {
            let re = PY_RE.get_or_init(|| {
                Regex::new(r"(?m)^(?:(?:async[ \t]+)?def|class)[ \t]+([A-Za-z_][A-Za-z0-9_]*)")
                    .expect("valid python def/class regex")
            });
            for cap in re.captures_iter(content) {
                if let Some(name) = cap.get(1) {
                    push_unique(&mut symbols, name.as_str());
                    if symbols.len() >= 6 {
                        break;
                    }
                }
            }
        }
        "go" => {
            let re = GO_RE.get_or_init(|| {
                Regex::new(
                    r"(?m)^(?:func[ \t]+(?:\([^)]+\)[ \t]+)?([A-Z][A-Za-z0-9_]*)|type[ \t]+([A-Z][A-Za-z0-9_]*))",
                )
                .expect("valid go exported symbol regex")
            });
            for cap in re.captures_iter(content) {
                if let Some(name) = cap.get(1).or_else(|| cap.get(2)) {
                    push_unique(&mut symbols, name.as_str());
                    if symbols.len() >= 6 {
                        break;
                    }
                }
            }
        }
        _ => {}
    }
    symbols
}

fn classify_repo_map_priority(rel_path: &str, has_symbols: bool) -> u8 {
    let file_name = Path::new(rel_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default();

    let is_root = !rel_path.contains('/');
    if is_root
        && (matches!(
            file_name,
            "package.json"
                | "Cargo.toml"
                | "pyproject.toml"
                | "go.mod"
                | "components.json"
                | "tsconfig.json"
                | "jsconfig.json"
        ) || file_name.starts_with("next.config.")
            || file_name.starts_with("vite.config.")
            || file_name.starts_with("tailwind.config."))
    {
        return 0;
    }

    let stem = Path::new(file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    if matches!(
        stem,
        "main"
            | "index"
            | "app"
            | "lib"
            | "mod"
            | "page"
            | "layout"
            | "route"
            | "server"
            | "__init__"
    ) {
        return 1;
    }

    if has_symbols {
        2
    } else {
        3
    }
}

fn push_unique(collection: &mut Vec<String>, item: &str) {
    if !collection.iter().any(|existing| existing == item) {
        collection.push(item.to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    struct TempWorkspace {
        path: PathBuf,
    }

    impl TempWorkspace {
        fn new(label: &str) -> Self {
            let path =
                std::env::temp_dir().join(format!("macchiato_ws_{}_{}", label, Uuid::new_v4()));
            fs::create_dir_all(&path).expect("create temp workspace");
            Self { path }
        }

        fn write(&self, rel: &str, content: &str) {
            let target = self.path.join(rel);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).expect("create parent dir");
            }
            fs::write(target, content).expect("write temp file");
        }
    }

    impl Drop for TempWorkspace {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn detects_next15_react19_tailwind_v4_shadcn_custom_alias_and_rules() {
        let ws = TempWorkspace::new("next15");
        ws.write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
        ws.write(
            "package.json",
            r#"{
              "name": "acme-app",
              "scripts": { "dev": "next dev" },
              "dependencies": {
                "next": "15.1.0",
                "react": "^19.0.0",
                "react-dom": "^19.0.0",
                "lucide-react": "^0.460.0"
              },
              "devDependencies": {
                "@tailwindcss/postcss": "^4.0.0",
                "tailwindcss": "^4.0.0",
                "typescript": "^5.7.0"
              }
            }"#,
        );
        ws.write(
            "tsconfig.json",
            r#"{
              // TypeScript config with comments
              "compilerOptions": {
                "baseUrl": ".",
                "paths": {
                  "@ui/*": ["./src/design-system/*"],
                  "@/*": ["./src/*"],
                }
              }
            }"#,
        );
        ws.write(
            "components.json",
            r#"{
              "style": "new-york",
              "rsc": true,
              "tsx": true,
              "tailwind": { "baseColor": "zinc" },
              "iconLibrary": "lucide",
              "aliases": {
                "ui": "@ui/primitives",
                "utils": "@/lib/utils"
              }
            }"#,
        );
        ws.write(
            "src/design-system/primitives/button.tsx",
            "export function Button() {}\n",
        );
        ws.write(
            "src/design-system/primitives/card.tsx",
            "export function Card() {}\n",
        );
        ws.write(
            "src/app/page.tsx",
            "export default function HomePage() { return null; }\n",
        );
        ws.write("src/app/globals.css", "@import \"tailwindcss\";\n");
        ws.write("AGENTS.md", "Use pnpm and keep components accessible.\n");

        let report = inspect_project_stack(&ws.path);
        assert_eq!(report.package_manager.as_deref(), Some("pnpm"));
        assert_eq!(report.next_router.as_deref(), Some("app"));
        assert_eq!(report.tailwind_version, Some(4));
        assert_eq!(
            report.framework_versions.get("next").map(String::as_str),
            Some("15.1.0")
        );
        assert_eq!(
            report.framework_versions.get("react").map(String::as_str),
            Some("^19.0.0")
        );
        assert_eq!(
            report.project_rules.as_deref(),
            Some("Use pnpm and keep components accessible.")
        );

        let shadcn = report.shadcn_config.expect("shadcn config detected");
        assert_eq!(shadcn.style.as_deref(), Some("new-york"));
        assert_eq!(shadcn.rsc, Some(true));
        assert_eq!(shadcn.tsx, Some(true));
        assert_eq!(shadcn.base_color.as_deref(), Some("zinc"));
        assert_eq!(shadcn.icon_library.as_deref(), Some("lucide"));
        assert_eq!(shadcn.ui_alias.as_deref(), Some("@ui/primitives"));
        assert_eq!(
            shadcn.ui_dir.as_deref(),
            Some("src/design-system/primitives")
        );
        assert_eq!(shadcn.installed_components, vec!["button", "card"]);
        assert_eq!(
            resolve_shadcn_ui_dir(&ws.path),
            Some(ws.path.join("src/design-system/primitives"))
        );
        assert!(report.repo_map.contains("src/app/page.tsx: HomePage"));
        assert!(report
            .repo_map
            .contains("src/design-system/primitives/button.tsx: Button"));
    }

    #[test]
    fn detects_python_and_rust_repos_and_repo_map_symbols() {
        let py_ws = TempWorkspace::new("python");
        py_ws.write("pyproject.toml", "[project]\nname = \"demo\"\n");
        py_ws.write(
            "app/service.py",
            "class JobRunner:\n    pass\n\nasync def run_job():\n    pass\n",
        );

        let py_report = inspect_project_stack(&py_ws.path);
        assert!(py_report.languages.contains(&"Python".to_string()));
        assert!(py_report.test_runners.contains(&"pytest".to_string()));
        assert!(py_report
            .repo_map
            .contains("app/service.py: JobRunner, run_job"));

        let rs_ws = TempWorkspace::new("rust");
        rs_ws.write(
            "Cargo.toml",
            "[package]\nname = \"demo\"\nversion = \"0.1.0\"\n",
        );
        rs_ws.write(
            "src/lib.rs",
            "pub struct Engine;\npub async fn start_engine() {}\n",
        );

        let rs_report = inspect_project_stack(&rs_ws.path);
        assert!(rs_report.languages.contains(&"Rust".to_string()));
        assert!(rs_report.test_runners.contains(&"cargo test".to_string()));
        assert!(rs_report
            .repo_map
            .contains("src/lib.rs: Engine, start_engine"));
    }

    #[test]
    fn handles_empty_repo_gracefully() {
        let empty_ws = TempWorkspace::new("empty");
        let report = inspect_project_stack(&empty_ws.path);
        assert!(report.languages.is_empty());
        assert!(report.frameworks.is_empty());
        assert_eq!(report.tailwind_version, None);
        assert_eq!(report.next_router, None);
        assert!(report.shadcn_config.is_none());
        assert!(report.project_rules.is_none());
        assert_eq!(report.repo_map, "");
        assert_eq!(resolve_shadcn_ui_dir(&empty_ws.path), None);
    }
}
