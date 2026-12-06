use chrono::Utc;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use similar::TextDiff;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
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
    resolve_shadcn_ui_dir,
};

const MAX_READ_BYTES: usize = 65_536;
const MAX_SEARCH_MATCHES: usize = 80;
const DEFAULT_COMMAND_TIMEOUT_SECS: u64 = 60;
const DEFAULT_FIND_FILES_LIMIT: usize = 60;
const MAX_FIND_FILES_LIMIT: usize = 200;
const MAX_API_LOOKUP_BYTES: usize = 16_384;
const DIAGNOSTICS_TIMEOUT_SECS: u64 = 8;
const MAX_DIAGNOSTICS_CHARS: usize = 4_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeSearchMatch {
    pub relative_path: String,
    pub line_number: usize,
    pub line_text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEditOperation {
    pub target_text: String,
    pub replacement_text: String,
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
pub fn find_workspace_files(
    pattern: String,
    max_results: Option<usize>,
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let root = get_active_workspace_root(&state)?;
    let limit = max_results
        .unwrap_or(DEFAULT_FIND_FILES_LIMIT)
        .min(MAX_FIND_FILES_LIMIT);
    find_files_in_root(&root, &pattern, limit)
}

pub fn find_files_in_root(
    root: &Path,
    pattern: &str,
    max_results: usize,
) -> Result<Vec<String>, String> {
    let trimmed = pattern.trim();
    if trimmed.is_empty() {
        return Err("File search pattern cannot be empty".to_string());
    }

    let limit = max_results.min(MAX_FIND_FILES_LIMIT);
    if limit == 0 {
        return Ok(Vec::new());
    }

    let include_hidden = trimmed.starts_with('.');
    let use_glob = trimmed.contains('*') || trimmed.contains('?');
    let glob_regex = if use_glob {
        Some(compile_glob_regex(trimmed)?)
    } else {
        None
    };
    let lower_substring = trimmed.to_lowercase();

    let walker = WalkDir::new(root).into_iter().filter_entry(|entry| {
        if entry.depth() == 0 {
            return true;
        }
        let name = entry.file_name().to_string_lossy();
        if entry.file_type().is_dir() {
            if is_ignored_directory(&name) {
                return false;
            }
            if !include_hidden && name.starts_with('.') {
                return false;
            }
        }
        true
    });

    let mut results = Vec::new();
    for entry_result in walker {
        let Ok(entry) = entry_result else { continue };
        if !entry.file_type().is_file() {
            continue;
        }

        let relative_path = entry
            .path()
            .strip_prefix(root)
            .unwrap_or(entry.path())
            .to_string_lossy()
            .replace('\\', "/");

        if relative_path.is_empty() || assert_file_access_allowed(&relative_path).is_err() {
            continue;
        }

        if !include_hidden
            && relative_path
                .split('/')
                .next()
                .map(|part| part.starts_with('.'))
                .unwrap_or(false)
        {
            continue;
        }

        let is_match = if let Some(regex) = glob_regex.as_ref() {
            regex.is_match(&relative_path)
        } else {
            relative_path.to_lowercase().contains(&lower_substring)
        };

        if is_match {
            results.push(relative_path);
        }
    }

    results.sort();
    results.truncate(limit);
    Ok(results)
}

fn compile_glob_regex(pattern: &str) -> Result<Regex, String> {
    let mut expr = String::from("(?:^|/)");
    let chars: Vec<char> = pattern.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '*' {
            if i + 1 < chars.len() && chars[i + 1] == '*' {
                if i + 2 < chars.len() && chars[i + 2] == '/' {
                    expr.push_str("(?:.*/)?");
                    i += 3;
                    continue;
                }
                expr.push_str(".*");
                i += 2;
                continue;
            }
            expr.push_str(".*");
            i += 1;
        } else if chars[i] == '?' {
            expr.push('.');
            i += 1;
        } else {
            expr.push_str(&regex::escape(&chars[i].to_string()));
            i += 1;
        }
    }
    expr.push('$');

    RegexBuilder::new(&expr)
        .case_insensitive(true)
        .build()
        .map_err(|err| format!("Invalid glob pattern '{}': {}", pattern, err))
}

#[tauri::command]
pub fn lookup_package_api(
    package_name: String,
    symbol_query: Option<String>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let root = get_active_workspace_root(&state)?;
    lookup_package_api_in_root(&root, &package_name, symbol_query.as_deref())
}

pub fn lookup_package_api_in_root(
    root: &Path,
    package_name: &str,
    symbol_query: Option<&str>,
) -> Result<String, String> {
    let trimmed_pkg = package_name.trim();
    if trimmed_pkg.is_empty() {
        return Err("Package name cannot be empty".to_string());
    }
    if trimmed_pkg.starts_with('/')
        || trimmed_pkg.starts_with('\\')
        || trimmed_pkg.contains("..")
        || trimmed_pkg.contains('\\')
        || trimmed_pkg.contains('\0')
    {
        return Err(format!(
            "Invalid package name '{}': path traversal is not allowed",
            package_name
        ));
    }

    let clean_query = symbol_query
        .map(str::trim)
        .filter(|value| !value.is_empty());

    let mut checked_locations = Vec::new();

    // Path A: Local shadcn/ui component lookup
    if let Some(ui_dir) = resolve_shadcn_ui_dir(root) {
        let ui_rel = path_relative_to_root(root, &ui_dir);
        checked_locations.push(format!("shadcn/ui ({})", ui_rel));
        if let Some(component_path) = resolve_local_shadcn_component(root, &ui_dir, trimmed_pkg) {
            let rel_path = path_relative_to_root(root, &component_path);
            assert_file_access_allowed(&rel_path)?;
            let content = fs::read_to_string(&component_path)
                .map_err(|err| format!("Failed to read '{}': {}", rel_path, err))?;
            let extracted = extract_api_declarations(&content, clean_query, true);
            let body = if extracted.is_empty() {
                if let Some(q) = clean_query {
                    format!("No declarations matching '{}' found in {}.", q, rel_path)
                } else {
                    format!("No exported component declarations found in {}.", rel_path)
                }
            } else {
                extracted
            };
            return Ok(truncate_to_bytes(
                format!("Source: {}\n\n{}", rel_path, body),
                MAX_API_LOOKUP_BYTES,
            ));
        }
    } else {
        checked_locations.push("shadcn/ui (not configured)".to_string());
    }

    // Path B: node_modules TypeScript definitions lookup
    if let Some((base_pkg, subpath)) = parse_npm_package_specifier(trimmed_pkg) {
        let pkg_dir = root.join("node_modules").join(&base_pkg);
        let types_pkg_name = if base_pkg.starts_with('@') {
            base_pkg.trim_start_matches('@').replace('/', "__")
        } else {
            base_pkg.clone()
        };
        let types_dir = root.join("node_modules/@types").join(&types_pkg_name);

        checked_locations.push(format!("node_modules/{}", base_pkg));
        checked_locations.push(format!("node_modules/@types/{}", types_pkg_name));

        let entry_dts = resolve_dts_entry(root, &pkg_dir, &subpath)
            .or_else(|| resolve_dts_entry(root, &types_dir, &subpath));

        if let Some(dts_path) = entry_dts {
            let rel_path = path_relative_to_root(root, &dts_path);
            let content = fs::read_to_string(&dts_path)
                .map_err(|err| format!("Failed to read '{}': {}", rel_path, err))?;

            let mut sections = Vec::new();
            let primary_extracted = extract_api_declarations(&content, clean_query, false);
            if !primary_extracted.is_empty() {
                sections.push(format!("Source: {}\n\n{}", rel_path, primary_extracted));
            }

            // Follow immediate relative .d.ts re-exports if primary file is a thin barrel or query didn't match directly
            let should_follow_reexports = primary_extracted.is_empty()
                || (clean_query.is_some() && sections.is_empty())
                || content.lines().count() <= 12;
            if should_follow_reexports {
                for reexport_path in collect_relative_dts_reexports(root, &dts_path, &content) {
                    if let Ok(re_content) = fs::read_to_string(&reexport_path) {
                        let re_extracted =
                            extract_api_declarations(&re_content, clean_query, false);
                        if !re_extracted.is_empty() {
                            let re_rel = path_relative_to_root(root, &reexport_path);
                            sections.push(format!("Source: {}\n\n{}", re_rel, re_extracted));
                        }
                    }
                    if sections.iter().map(|s| s.len()).sum::<usize>() >= MAX_API_LOOKUP_BYTES {
                        break;
                    }
                }
            }

            if sections.is_empty() {
                let fallback_msg = if let Some(q) = clean_query {
                    format!(
                        "Source: {}\n\nNo declarations matching '{}' found in {}.",
                        rel_path, q, rel_path
                    )
                } else {
                    format!(
                        "Source: {}\n\nNo exported TypeScript declarations found in {}.",
                        rel_path, rel_path
                    )
                };
                return Ok(truncate_to_bytes(fallback_msg, MAX_API_LOOKUP_BYTES));
            }

            return Ok(truncate_to_bytes(
                sections.join("\n\n---\n\n"),
                MAX_API_LOOKUP_BYTES,
            ));
        }
    }

    Ok(format!(
        "No local API definitions found for '{}'. Checked: {}.",
        trimmed_pkg,
        checked_locations.join(", ")
    ))
}

fn path_relative_to_root(root: &Path, path: &Path) -> String {
    let canonical_root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let canonical_path = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    canonical_path
        .strip_prefix(&canonical_root)
        .or_else(|_| path.strip_prefix(root))
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn is_path_inside_root(root: &Path, candidate: &Path) -> bool {
    let Ok(canonical_root) = root.canonicalize() else {
        return false;
    };
    let Ok(canonical_candidate) = candidate.canonicalize() else {
        return false;
    };
    canonical_candidate.starts_with(&canonical_root)
}

fn resolve_local_shadcn_component(
    root: &Path,
    ui_dir: &Path,
    package_name: &str,
) -> Option<PathBuf> {
    if !ui_dir.is_dir() {
        return None;
    }

    let mut candidate = package_name;
    for prefix in [
        "@/components/ui/",
        "~/components/ui/",
        "components/ui/",
        "shadcn/",
        "ui/",
    ] {
        if let Some(stripped) = candidate.strip_prefix(prefix) {
            candidate = stripped;
            break;
        }
    }

    for ext in [".tsx", ".ts", ".jsx", ".js"] {
        if let Some(stripped) = candidate.strip_suffix(ext) {
            candidate = stripped;
            break;
        }
    }

    let clean = candidate.trim_matches('/');
    if clean.is_empty() || clean.contains('/') || clean.contains("..") {
        return None;
    }

    for ext in ["tsx", "ts", "jsx", "js"] {
        let direct = ui_dir.join(format!("{}.{}", clean, ext));
        if direct.is_file() && is_path_inside_root(root, &direct) {
            return Some(direct);
        }
        let nested = ui_dir.join(clean).join(format!("index.{}", ext));
        if nested.is_file() && is_path_inside_root(root, &nested) {
            return Some(nested);
        }
    }

    None
}

fn parse_npm_package_specifier(specifier: &str) -> Option<(String, String)> {
    let clean = specifier.trim().trim_end_matches('/');
    if clean.is_empty() {
        return None;
    }

    if clean.starts_with('@') {
        let mut parts = clean.splitn(3, '/');
        let scope = parts.next()?;
        let name = parts.next()?;
        if scope.len() <= 1 || name.is_empty() {
            return None;
        }
        let base_pkg = format!("{}/{}", scope, name);
        let subpath = parts.next().unwrap_or("").to_string();
        Some((base_pkg, subpath))
    } else {
        let mut parts = clean.splitn(2, '/');
        let name = parts.next()?;
        if name.is_empty() {
            return None;
        }
        let subpath = parts.next().unwrap_or("").to_string();
        Some((name.to_string(), subpath))
    }
}

fn resolve_dts_entry(root: &Path, pkg_root: &Path, subpath: &str) -> Option<PathBuf> {
    if !pkg_root.is_dir() {
        return None;
    }

    let pkg_json_path = pkg_root.join("package.json");
    if let Ok(raw_json) = fs::read_to_string(&pkg_json_path) {
        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw_json) {
            if let Some(exports) = parsed.get("exports") {
                if let Some(resolved) = resolve_types_from_exports(root, pkg_root, exports, subpath)
                {
                    return Some(resolved);
                }
            }

            if subpath.is_empty() {
                for key in ["types", "typings"] {
                    if let Some(rel) = parsed.get(key).and_then(|v| v.as_str()) {
                        let candidate = pkg_root.join(rel.trim_start_matches("./"));
                        if candidate.is_file() && is_path_inside_root(root, &candidate) {
                            return Some(candidate);
                        }
                    }
                }
            }
        }
    }

    let mut candidates = Vec::new();
    if subpath.is_empty() {
        candidates.push(pkg_root.join("index.d.ts"));
        candidates.push(pkg_root.join("index.d.mts"));
        candidates.push(pkg_root.join("dist/index.d.ts"));
    } else {
        candidates.push(pkg_root.join(format!("{}.d.ts", subpath)));
        candidates.push(pkg_root.join(format!("{}.d.mts", subpath)));
        candidates.push(pkg_root.join(subpath).join("index.d.ts"));
        candidates.push(pkg_root.join("dist").join(format!("{}.d.ts", subpath)));
        candidates.push(pkg_root.join("dist").join(subpath).join("index.d.ts"));
    }

    candidates
        .into_iter()
        .find(|candidate| candidate.is_file() && is_path_inside_root(root, candidate))
}

fn resolve_types_from_exports(
    root: &Path,
    pkg_root: &Path,
    exports: &serde_json::Value,
    subpath: &str,
) -> Option<PathBuf> {
    let export_key = if subpath.is_empty() {
        ".".to_string()
    } else {
        format!("./{}", subpath)
    };

    if let Some(obj) = exports.as_object() {
        if let Some(entry) = obj.get(&export_key) {
            if let Some(types_rel) = extract_types_path_from_value(entry) {
                let candidate = pkg_root.join(types_rel.trim_start_matches("./"));
                if candidate.is_file() && is_path_inside_root(root, &candidate) {
                    return Some(candidate);
                }
            }
        }

        if subpath.is_empty() && !obj.contains_key(".") {
            if let Some(types_rel) = extract_types_path_from_value(exports) {
                let candidate = pkg_root.join(types_rel.trim_start_matches("./"));
                if candidate.is_file() && is_path_inside_root(root, &candidate) {
                    return Some(candidate);
                }
            }
        }

        if !subpath.is_empty() {
            for (pattern, entry) in obj {
                if let Some((prefix, suffix)) = pattern.split_once('*') {
                    let target_key = format!("./{}", subpath);
                    if target_key.starts_with(prefix) && target_key.ends_with(suffix) {
                        let matched = &target_key[prefix.len()..target_key.len() - suffix.len()];
                        if let Some(template) = extract_types_path_from_value(entry) {
                            let resolved_rel = template.replace('*', matched);
                            let candidate = pkg_root.join(resolved_rel.trim_start_matches("./"));
                            if candidate.is_file() && is_path_inside_root(root, &candidate) {
                                return Some(candidate);
                            }
                        }
                    }
                }
            }
        }
    } else if subpath.is_empty() {
        if let Some(types_rel) = extract_types_path_from_value(exports) {
            let candidate = pkg_root.join(types_rel.trim_start_matches("./"));
            if candidate.is_file() && is_path_inside_root(root, &candidate) {
                return Some(candidate);
            }
        }
    }

    None
}

fn extract_types_path_from_value(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::String(s) => {
            if s.ends_with(".d.ts") || s.ends_with(".d.mts") || s.ends_with(".d.cts") {
                Some(s.clone())
            } else {
                None
            }
        }
        serde_json::Value::Object(map) => {
            if let Some(types_val) = map.get("types") {
                if let Some(found) = extract_types_path_from_value(types_val) {
                    return Some(found);
                }
            }
            for condition in ["import", "default", "node", "browser", "require"] {
                if let Some(nested) = map.get(condition) {
                    if let Some(found) = extract_types_path_from_value(nested) {
                        return Some(found);
                    }
                }
            }
            None
        }
        _ => None,
    }
}

fn collect_relative_dts_reexports(root: &Path, dts_path: &Path, content: &str) -> Vec<PathBuf> {
    let Some(parent_dir) = dts_path.parent() else {
        return Vec::new();
    };

    let mut targets = Vec::new();
    let mut seen = HashSet::new();

    for line in content.lines() {
        let trimmed = line.trim();
        let specifier = if let Some(rest) = trimmed.strip_prefix("/// <reference path=") {
            extract_quoted_token(rest)
        } else if (trimmed.starts_with("export ") || trimmed.starts_with("import "))
            && trimmed.contains(" from ")
        {
            trimmed
                .split(" from ")
                .nth(1)
                .and_then(extract_quoted_token)
        } else {
            None
        };

        let Some(rel_spec) = specifier else {
            continue;
        };
        if !rel_spec.starts_with('.') {
            continue;
        }

        let clean_spec = rel_spec.trim_end_matches(".js").trim_end_matches(".mjs");
        let candidates = [
            parent_dir.join(rel_spec),
            parent_dir.join(format!("{}.d.ts", clean_spec)),
            parent_dir.join(format!("{}.d.mts", clean_spec)),
            parent_dir.join(clean_spec).join("index.d.ts"),
        ];

        for candidate in candidates {
            if candidate.is_file()
                && candidate != dts_path
                && is_path_inside_root(root, &candidate)
                && seen.insert(candidate.clone())
            {
                targets.push(candidate);
                break;
            }
        }

        if targets.len() >= 4 {
            break;
        }
    }

    targets
}

fn extract_quoted_token(input: &str) -> Option<&str> {
    let quote_char = input.chars().find(|&c| c == '"' || c == '\'')?;
    let start = input.find(quote_char)? + 1;
    let rest = &input[start..];
    let end = rest.find(quote_char)?;
    Some(&rest[..end])
}

fn extract_api_declarations(
    content: &str,
    symbol_query: Option<&str>,
    is_component_source: bool,
) -> String {
    let lines: Vec<&str> = content.lines().collect();
    if lines.is_empty() {
        return String::new();
    }

    let mut ranges: Vec<(usize, usize)> = Vec::new();

    if let Some(query) = symbol_query {
        let lower_query = query.to_lowercase();
        for (idx, line) in lines.iter().enumerate() {
            if !line.to_lowercase().contains(&lower_query) {
                continue;
            }
            let mut start = idx;
            if start > 0 && is_comment_or_doc_line(lines[start - 1]) {
                start -= 1;
                if start > 0 && is_comment_or_doc_line(lines[start - 1]) {
                    start -= 1;
                }
            }
            let end = expand_declaration_block(&lines, idx, 25);
            ranges.push((start, end));
        }
    } else {
        let mut idx = 0;
        while idx < lines.len() {
            let trimmed = lines[idx].trim();
            let is_decl = if is_component_source {
                is_component_declaration_line(trimmed)
            } else {
                is_dts_declaration_line(trimmed)
            };

            if is_decl {
                let end = expand_declaration_block(&lines, idx, 15);
                ranges.push((idx, end));
                idx = end + 1;
            } else {
                idx += 1;
            }
        }
    }

    if ranges.is_empty() {
        return String::new();
    }

    // Merge overlapping/adjacent ranges
    ranges.sort_by_key(|r| r.0);
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for (start, end) in ranges {
        if let Some(last) = merged.last_mut() {
            if start <= last.1 + 1 {
                last.1 = last.1.max(end);
                continue;
            }
        }
        merged.push((start, end));
    }

    let mut chunks = Vec::new();
    let mut total_bytes = 0usize;
    for (start, end) in merged {
        let mut block = String::new();
        for line_idx in start..=end.min(lines.len().saturating_sub(1)) {
            block.push_str(&format!("L{}: {}\n", line_idx + 1, lines[line_idx]));
        }
        let block_trimmed = block.trim_end().to_string();
        total_bytes += block_trimmed.len();
        chunks.push(block_trimmed);
        if total_bytes >= MAX_API_LOOKUP_BYTES {
            break;
        }
    }

    chunks.join("\n\n")
}

fn is_comment_or_doc_line(line: &str) -> bool {
    let trimmed = line.trim();
    trimmed.starts_with("///")
        || trimmed.starts_with("/**")
        || trimmed.starts_with('*')
        || trimmed.starts_with("*/")
        || trimmed.starts_with("//")
}

fn is_dts_declaration_line(trimmed: &str) -> bool {
    if trimmed.is_empty() || trimmed == "export {};" || trimmed == "export {}" {
        return false;
    }
    const PREFIXES: &[&str] = &[
        "export ",
        "declare ",
        "interface ",
        "type ",
        "function ",
        "const ",
        "class ",
        "enum ",
        "namespace ",
    ];
    PREFIXES.iter().any(|prefix| trimmed.starts_with(prefix))
}

fn is_component_declaration_line(trimmed: &str) -> bool {
    if trimmed.is_empty() || trimmed.starts_with("import ") {
        return false;
    }
    is_dts_declaration_line(trimmed)
        || (trimmed.starts_with("const ") && trimmed.contains("cva("))
        || trimmed.starts_with("export default ")
}

fn expand_declaration_block(lines: &[&str], start_idx: usize, max_lines: usize) -> usize {
    let mut brace_depth: isize = 0;
    let mut paren_depth: isize = 0;
    let mut saw_opener = false;
    let limit = (start_idx + max_lines).min(lines.len());

    for (offset, line) in lines[start_idx..limit].iter().enumerate() {
        let idx = start_idx + offset;
        for ch in line.chars() {
            match ch {
                '{' => {
                    brace_depth += 1;
                    saw_opener = true;
                }
                '}' => {
                    brace_depth -= 1;
                }
                '(' => {
                    paren_depth += 1;
                    saw_opener = true;
                }
                ')' => {
                    paren_depth -= 1;
                }
                _ => {}
            }
        }

        let trimmed = line.trim();
        if !saw_opener {
            if trimmed.ends_with(';') || offset >= 2 {
                return idx;
            }
        } else if brace_depth <= 0 && paren_depth <= 0 {
            return idx;
        }
    }

    limit.saturating_sub(1)
}

fn truncate_to_bytes(text: String, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text;
    }
    let marker = "\n... [API output truncated for context budget] ...";
    let target = max_bytes.saturating_sub(marker.len());
    let mut end = target.min(text.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = text[..end].to_string();
    out.push_str(marker);
    out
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

    let (updated, count) = apply_text_replacement(&original, &target_text, &replacement_text)?;
    let unified_diff = build_unified_diff(&relative_path, &original, &updated);

    Ok(EditDiffPreview {
        relative_path,
        unified_diff,
        is_new_file: false,
        occurrences_replaced: count,
    })
}

#[tauri::command]
pub fn preview_workspace_multi_edit(
    relative_path: String,
    edits: Vec<FileEditOperation>,
    state: State<'_, AppState>,
) -> Result<EditDiffPreview, String> {
    if edits.is_empty() {
        return Err("At least one edit operation is required".to_string());
    }
    assert_file_access_allowed(&relative_path)?;
    let root = get_active_workspace_root(&state)?;
    let full_path = resolve_safe_workspace_path(&root, &relative_path)?;
    let original = fs::read_to_string(&full_path).map_err(|err| {
        format!(
            "Failed to read '{}' for multi-edit preview: {}",
            relative_path, err
        )
    })?;

    let (updated, total_replaced) = apply_multi_edit_to_content(&original, &edits)?;
    let unified_diff = build_unified_diff(&relative_path, &original, &updated);

    Ok(EditDiffPreview {
        relative_path,
        unified_diff,
        is_new_file: false,
        occurrences_replaced: total_replaced,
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

    let (updated, _) = apply_text_replacement(&original, &target_text, &replacement_text)?;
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
pub fn apply_workspace_multi_edit(
    relative_path: String,
    edits: Vec<FileEditOperation>,
    state: State<'_, AppState>,
) -> Result<EditApplyResult, String> {
    if edits.is_empty() {
        return Err("At least one edit operation is required".to_string());
    }
    assert_file_access_allowed(&relative_path)?;
    let root = get_active_workspace_root(&state)?;
    let full_path = resolve_safe_workspace_path(&root, &relative_path)?;
    let original = fs::read_to_string(&full_path)
        .map_err(|err| format!("Failed to read '{}' for multi-edit: {}", relative_path, err))?;

    let (updated, _) = apply_multi_edit_to_content(&original, &edits)?;
    let unified_diff = build_unified_diff(&relative_path, &original, &updated);
    let snapshot_id = record_snapshot(
        &state,
        &relative_path,
        Some(original),
        format!("Multi-edited {} ({} edits)", relative_path, edits.len()),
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

#[tauri::command]
pub async fn run_quick_diagnostics(
    relative_paths: Vec<String>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let root = get_active_workspace_root(&state)?;
    run_quick_diagnostics_in_root(&root, &relative_paths).await
}

pub async fn run_quick_diagnostics_in_root(
    root: &Path,
    relative_paths: &[String],
) -> Result<String, String> {
    let mut js_ts_files = Vec::new();
    let mut has_ts_files = false;
    let mut rust_cargo_tomls: BTreeSet<PathBuf> = BTreeSet::new();
    let mut py_files = Vec::new();
    let mut has_go_files = false;
    let mut seen_paths = HashSet::new();

    for rel in relative_paths {
        let trimmed = rel.trim();
        if trimmed.is_empty() || !seen_paths.insert(trimmed.to_string()) {
            continue;
        }
        if assert_file_access_allowed(trimmed).is_err() {
            continue;
        }
        let Ok(full_path) = resolve_safe_workspace_path(root, trimmed) else {
            continue;
        };
        if !full_path.is_file() {
            continue;
        }

        let ext = full_path
            .extension()
            .and_then(|e| e.to_str())
            .map(str::to_lowercase)
            .unwrap_or_default();

        match ext.as_str() {
            "ts" | "tsx" => {
                has_ts_files = true;
                js_ts_files.push(trimmed.to_string());
            }
            "js" | "jsx" | "mjs" | "cjs" => {
                js_ts_files.push(trimmed.to_string());
            }
            "rs" => {
                if let Some(cargo_toml) = find_nearest_cargo_toml(root, &full_path) {
                    rust_cargo_tomls.insert(cargo_toml);
                }
            }
            "py" => {
                py_files.push(trimmed.to_string());
            }
            "go" => {
                has_go_files = true;
            }
            _ => {}
        }
    }

    let mut ran_any_check = false;
    let mut diagnostics_output = Vec::new();

    // 1. JS/TS lint + typecheck
    if !js_ts_files.is_empty() {
        let biome_bin = root.join("node_modules/.bin/biome");
        let has_biome_config =
            root.join("biome.json").exists() || root.join("biome.jsonc").exists();
        let eslint_bin = root.join("node_modules/.bin/eslint");
        let has_eslint_config = [
            "eslint.config.js",
            "eslint.config.mjs",
            "eslint.config.ts",
            ".eslintrc",
            ".eslintrc.json",
            ".eslintrc.js",
            ".eslintrc.cjs",
        ]
        .iter()
        .any(|cfg| root.join(cfg).exists());

        if biome_bin.is_file() && has_biome_config {
            let mut cmd = Command::new(&biome_bin);
            cmd.arg("lint").args(&js_ts_files).current_dir(root);
            if let Some((ran, msg)) = run_diagnostic_command(&mut cmd, "biome").await {
                ran_any_check |= ran;
                if let Some(err_text) = msg {
                    diagnostics_output.push(err_text);
                }
            }
        } else if eslint_bin.is_file() && has_eslint_config {
            let mut cmd = Command::new(&eslint_bin);
            cmd.args(&js_ts_files).current_dir(root);
            if let Some((ran, msg)) = run_diagnostic_command(&mut cmd, "eslint").await {
                ran_any_check |= ran;
                if let Some(err_text) = msg {
                    diagnostics_output.push(err_text);
                }
            }
        }

        if has_ts_files {
            let tsc_bin = root.join("node_modules/.bin/tsc");
            if tsc_bin.is_file() && root.join("tsconfig.json").exists() {
                let mut cmd = Command::new(&tsc_bin);
                cmd.args(["--noEmit", "--pretty", "false"])
                    .current_dir(root);
                if let Some((ran, msg)) = run_diagnostic_command(&mut cmd, "tsc").await {
                    ran_any_check |= ran;
                    if let Some(err_text) = msg {
                        diagnostics_output.push(err_text);
                    }
                }
            }
        }
    }

    // 2. Rust cargo check
    for cargo_toml in rust_cargo_tomls {
        let mut cmd = Command::new("cargo");
        cmd.arg("check")
            .arg("--manifest-path")
            .arg(&cargo_toml)
            .args(["--message-format=short", "--quiet"])
            .current_dir(root);
        if let Some((ran, msg)) = run_diagnostic_command(&mut cmd, "cargo check").await {
            ran_any_check |= ran;
            if let Some(err_text) = msg {
                diagnostics_output.push(err_text);
            }
        }
    }

    // 3. Python ruff / py_compile
    if !py_files.is_empty() {
        let mut ruff_cmd = Command::new("ruff");
        ruff_cmd.arg("check").args(&py_files).current_dir(root);
        match run_diagnostic_command(&mut ruff_cmd, "ruff").await {
            Some((ran, msg)) => {
                ran_any_check |= ran;
                if let Some(err_text) = msg {
                    diagnostics_output.push(err_text);
                }
            }
            None => {
                let mut py_cmd = Command::new("python3");
                py_cmd
                    .args(["-m", "py_compile"])
                    .args(&py_files)
                    .current_dir(root);
                if let Some((ran, msg)) = run_diagnostic_command(&mut py_cmd, "py_compile").await {
                    ran_any_check |= ran;
                    if let Some(err_text) = msg {
                        diagnostics_output.push(err_text);
                    }
                }
            }
        }
    }

    // 4. Go vet
    if has_go_files && root.join("go.mod").exists() {
        let mut cmd = Command::new("go");
        cmd.args(["vet", "./..."]).current_dir(root);
        if let Some((ran, msg)) = run_diagnostic_command(&mut cmd, "go vet").await {
            ran_any_check |= ran;
            if let Some(err_text) = msg {
                diagnostics_output.push(err_text);
            }
        }
    }

    if !ran_any_check {
        return Ok("No local diagnostics configured for these files.".to_string());
    }

    if diagnostics_output.is_empty() {
        return Ok("OK (no diagnostics)".to_string());
    }

    let combined = diagnostics_output.join("\n\n");
    Ok(truncate_chars(combined, MAX_DIAGNOSTICS_CHARS))
}

fn find_nearest_cargo_toml(root: &Path, file_path: &Path) -> Option<PathBuf> {
    let canonical_root = root.canonicalize().ok()?;
    let mut current = file_path.parent()?.canonicalize().ok()?;
    loop {
        if !current.starts_with(&canonical_root) {
            return None;
        }
        let candidate = current.join("Cargo.toml");
        if candidate.is_file() {
            return Some(candidate);
        }
        if current == canonical_root {
            return None;
        }
        current = current.parent()?.to_path_buf();
    }
}

async fn run_diagnostic_command(cmd: &mut Command, label: &str) -> Option<(bool, Option<String>)> {
    cmd.stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let child = match cmd.spawn() {
        Ok(child) => child,
        Err(_) => return None,
    };

    match timeout(
        Duration::from_secs(DIAGNOSTICS_TIMEOUT_SECS),
        child.wait_with_output(),
    )
    .await
    {
        Ok(Ok(output)) => {
            if output.status.success() {
                Some((true, None))
            } else {
                let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                let combined = match (stdout.is_empty(), stderr.is_empty()) {
                    (false, false) => format!("{}\n{}", stdout, stderr),
                    (false, true) => stdout,
                    (true, false) => stderr,
                    (true, true) => format!("Exited with status {}", output.status),
                };
                Some((true, Some(format!("[{}]\n{}", label, combined))))
            }
        }
        Ok(Err(err)) => Some((
            true,
            Some(format!("[{}] failed to execute: {}", label, err)),
        )),
        Err(_) => Some((
            true,
            Some(format!(
                "[{}] timed out after {} seconds",
                label, DIAGNOSTICS_TIMEOUT_SECS
            )),
        )),
    }
}

fn truncate_chars(text: String, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text;
    }
    let marker = "\n... [diagnostics truncated] ...";
    let keep = max_chars.saturating_sub(marker.chars().count());
    let mut cut: String = text.chars().take(keep).collect();
    cut.push_str(marker);
    cut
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

#[derive(Debug, Clone, Copy)]
struct LineSpan {
    start: usize,
    content_end: usize,
    full_end: usize,
}

fn collect_line_spans(text: &str) -> Vec<LineSpan> {
    let mut spans = Vec::new();
    let bytes = text.as_bytes();
    let mut start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\n' {
            let content_end = if i > start && bytes[i - 1] == b'\r' {
                i - 1
            } else {
                i
            };
            spans.push(LineSpan {
                start,
                content_end,
                full_end: i + 1,
            });
            start = i + 1;
        }
        i += 1;
    }
    if start < bytes.len() {
        spans.push(LineSpan {
            start,
            content_end: bytes.len(),
            full_end: bytes.len(),
        });
    }
    spans
}

fn leading_whitespace(line: &str) -> &str {
    let len = line
        .char_indices()
        .find(|(_, ch)| !ch.is_whitespace())
        .map(|(idx, _)| idx)
        .unwrap_or(line.len());
    &line[..len]
}

fn reindent_replacement(
    replacement: &str,
    orig_indent: &str,
    target_indent: &str,
    line_ending: &str,
    include_trailing_nl: bool,
) -> String {
    if replacement.is_empty() {
        return String::new();
    }

    let stripped = replacement
        .strip_suffix("\r\n")
        .or_else(|| replacement.strip_suffix('\n'))
        .unwrap_or(replacement);

    let raw_lines: Vec<&str> = stripped
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect();

    let non_empty_lines: Vec<&str> = raw_lines
        .iter()
        .copied()
        .filter(|line| !line.trim().is_empty())
        .collect();

    let strip_prefix = if orig_indent == target_indent {
        ""
    } else if !non_empty_lines.is_empty()
        && non_empty_lines
            .iter()
            .all(|line| line.starts_with(target_indent))
    {
        target_indent
    } else {
        non_empty_lines
            .iter()
            .map(|line| leading_whitespace(line))
            .min_by_key(|indent| indent.len())
            .unwrap_or("")
    };

    let mut formatted_lines = Vec::with_capacity(raw_lines.len());
    for line in raw_lines {
        if line.trim().is_empty() {
            formatted_lines.push(String::new());
        } else if orig_indent == target_indent {
            formatted_lines.push(line.to_string());
        } else {
            let without_prefix = line.strip_prefix(strip_prefix).unwrap_or(line);
            formatted_lines.push(format!("{}{}", orig_indent, without_prefix));
        }
    }

    let mut out = formatted_lines.join(line_ending);
    if include_trailing_nl {
        out.push_str(line_ending);
    }
    out
}

fn tokenize_for_similarity(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    for ch in text.chars() {
        if ch.is_alphanumeric() || ch == '_' {
            for lower in ch.to_lowercase() {
                current.push(lower);
            }
        } else if !current.is_empty() {
            tokens.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

pub fn apply_text_replacement(
    original: &str,
    target: &str,
    replacement: &str,
) -> Result<(String, usize), String> {
    if target.is_empty() {
        return Err("Target text cannot be empty".to_string());
    }

    // Step 1: Exact match
    let exact_count = original.matches(target).count();
    if exact_count > 0 {
        return Ok((original.replace(target, replacement), exact_count));
    }

    // Step 2: Unique whitespace-normalized line-block fallback
    let line_ending = if original.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let orig_spans = collect_line_spans(original);
    let target_lines: Vec<&str> = target.lines().collect();
    let target_trimmed: Vec<&str> = target_lines.iter().map(|line| line.trim()).collect();
    let has_non_empty_target = target_trimmed.iter().any(|line| !line.is_empty());

    if has_non_empty_target
        && !target_trimmed.is_empty()
        && orig_spans.len() >= target_trimmed.len()
    {
        let mut matched_starts = Vec::new();
        for start_idx in 0..=(orig_spans.len() - target_trimmed.len()) {
            let all_match = (0..target_trimmed.len()).all(|offset| {
                let span = orig_spans[start_idx + offset];
                original[span.start..span.content_end].trim() == target_trimmed[offset]
            });
            if all_match {
                matched_starts.push(start_idx);
            }
        }

        if matched_starts.len() == 1 {
            let start_idx = matched_starts[0];
            let end_idx = start_idx + target_trimmed.len() - 1;
            let span_start = orig_spans[start_idx].start;

            let target_has_trailing_nl = target.ends_with('\n');
            let repl_has_trailing_nl = replacement.ends_with('\n');
            let replace_full_end =
                target_has_trailing_nl && (replacement.is_empty() || repl_has_trailing_nl);
            let span_end = if replace_full_end {
                orig_spans[end_idx].full_end
            } else {
                orig_spans[end_idx].content_end
            };

            let orig_indent = (start_idx..=end_idx)
                .map(|idx| {
                    let span = orig_spans[idx];
                    &original[span.start..span.content_end]
                })
                .find(|line| !line.trim().is_empty())
                .map(leading_whitespace)
                .unwrap_or("");

            let target_indent = target_lines
                .iter()
                .copied()
                .find(|line| !line.trim().is_empty())
                .map(leading_whitespace)
                .unwrap_or("");

            let orig_end_had_nl = orig_spans[end_idx].full_end > orig_spans[end_idx].content_end;
            let include_trailing_nl = (replace_full_end && orig_end_had_nl)
                || (!replace_full_end && repl_has_trailing_nl);

            let formatted_replacement = reindent_replacement(
                replacement,
                orig_indent,
                target_indent,
                line_ending,
                include_trailing_nl,
            );

            let mut updated = String::with_capacity(
                original.len() - (span_end - span_start) + formatted_replacement.len(),
            );
            updated.push_str(&original[..span_start]);
            updated.push_str(&formatted_replacement);
            updated.push_str(&original[span_end..]);

            return Ok((updated, 1));
        }

        if matched_starts.len() > 1 {
            let line_list: Vec<String> = matched_starts
                .iter()
                .take(5)
                .map(|idx| (idx + 1).to_string())
                .collect();
            return Err(format!(
                "Target text matched {} locations when ignoring indentation/whitespace (starting at lines {}). Provide more surrounding context lines to make the match unique.",
                matched_starts.len(),
                line_list.join(", ")
            ));
        }
    }

    // Step 3: Mismatch recovery — find closest line window by token overlap
    let target_tokens: HashSet<String> = tokenize_for_similarity(target).into_iter().collect();
    if orig_spans.is_empty() || target_tokens.is_empty() {
        return Err(
            "Target text was not found in the file. Read the file again for exact context."
                .to_string(),
        );
    }

    let line_tokens: Vec<HashSet<String>> = orig_spans
        .iter()
        .map(|span| {
            tokenize_for_similarity(&original[span.start..span.content_end])
                .into_iter()
                .collect()
        })
        .collect();

    let win_len = target_lines.len().max(1).min(orig_spans.len());
    let mut window_counts: HashMap<&str, usize> = HashMap::new();
    for tokens in &line_tokens[..win_len] {
        for tok in tokens {
            *window_counts.entry(tok.as_str()).or_insert(0) += 1;
        }
    }

    let mut best_start = 0usize;

    let score_window = |counts: &HashMap<&str, usize>| -> (usize, usize) {
        let overlap = target_tokens
            .iter()
            .filter(|tok| counts.contains_key(tok.as_str()))
            .count();
        if overlap == 0 {
            return (0, 0);
        }
        let union = target_tokens.len() + counts.len() - overlap;
        let jaccard_millis = (overlap * 1000) / union.max(1);
        (overlap, jaccard_millis)
    };

    let mut best_score = score_window(&window_counts);

    for start_idx in 1..=(orig_spans.len() - win_len) {
        for tok in &line_tokens[start_idx - 1] {
            if let Some(count) = window_counts.get_mut(tok.as_str()) {
                *count -= 1;
                if *count == 0 {
                    window_counts.remove(tok.as_str());
                }
            }
        }
        for tok in &line_tokens[start_idx + win_len - 1] {
            *window_counts.entry(tok.as_str()).or_insert(0) += 1;
        }

        let current_score = score_window(&window_counts);
        if current_score > best_score {
            best_score = current_score;
            best_start = start_idx;
        }
    }

    if best_score.0 == 0 {
        return Err(
            "Target text was not found in the file. Read the file again for exact context."
                .to_string(),
        );
    }

    let snippet_end = (best_start + win_len)
        .min(best_start + 8)
        .min(orig_spans.len());
    let mut snippet = String::new();
    for (offset, span) in orig_spans[best_start..snippet_end].iter().enumerate() {
        let line_no = best_start + offset + 1;
        let line_text = &original[span.start..span.content_end];
        let truncated: String = line_text.chars().take(160).collect();
        snippet.push_str(&format!("{:>4} | {}\n", line_no, truncated));
    }

    Err(format!(
        "Target text was not found in the file. Closest match found around lines {}-{}:\n{}Read those lines or adjust targetText for an exact match.",
        best_start + 1,
        best_start + win_len,
        snippet.trim_end()
    ))
}

pub fn apply_multi_edit_to_content(
    original: &str,
    edits: &[FileEditOperation],
) -> Result<(String, usize), String> {
    if edits.is_empty() {
        return Err("At least one edit operation is required".to_string());
    }

    let mut current = original.to_string();
    let mut total_replaced = 0usize;

    for (idx, edit) in edits.iter().enumerate() {
        let (updated, count) =
            apply_text_replacement(&current, &edit.target_text, &edit.replacement_text)
                .map_err(|err| format!("Edit #{}: {}", idx + 1, err))?;
        current = updated;
        total_replaced += count;
    }

    Ok((current, total_replaced))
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let unique = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "macchiato_tools_test_{}_{}_{}",
                label,
                std::process::id(),
                unique
            ));
            fs::create_dir_all(&path).unwrap();
            Self { path }
        }

        fn write(&self, rel: &str, content: &str) {
            let full = self.path.join(rel);
            if let Some(parent) = full.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(full, content).unwrap();
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn find_files_supports_glob_substring_and_ignores_sensitive_or_build_dirs() {
        let dir = TempDir::new("find_files");
        dir.write("src/components/Button.tsx", "export function Button() {}");
        dir.write("src/components/Card.tsx", "export function Card() {}");
        dir.write("src/lib/utils.ts", "export const cn = () => '';");
        dir.write("node_modules/react/index.js", "// ignored");
        dir.write(".git/HEAD", "ref: refs/heads/main");
        dir.write(".env", "SECRET=123");
        dir.write(".env.example", "API_URL=http://localhost:3000");

        let tsx_matches = find_files_in_root(&dir.path, "*.tsx", 60).unwrap();
        assert_eq!(
            tsx_matches,
            vec!["src/components/Button.tsx", "src/components/Card.tsx"]
        );

        let substr_matches = find_files_in_root(&dir.path, "utils", 60).unwrap();
        assert_eq!(substr_matches, vec!["src/lib/utils.ts"]);

        let hidden_matches = find_files_in_root(&dir.path, ".env*", 60).unwrap();
        assert_eq!(hidden_matches, vec![".env.example"]);

        let single_char_glob = find_files_in_root(&dir.path, "Car?.tsx", 60).unwrap();
        assert_eq!(single_char_glob, vec!["src/components/Card.tsx"]);
    }

    #[test]
    fn lookup_package_api_resolves_node_modules_scoped_and_subpath_dts() {
        let dir = TempDir::new("pkg_api_dts");
        dir.write(
            "node_modules/@radix-ui/react-dialog/package.json",
            r#"{
              "name": "@radix-ui/react-dialog",
              "types": "./dist/index.d.ts"
            }"#,
        );
        dir.write(
            "node_modules/@radix-ui/react-dialog/dist/index.d.ts",
            r#"export interface DialogProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}
export declare function Root(props: DialogProps): JSX.Element;
export declare function Trigger(props: { asChild?: boolean }): JSX.Element;
"#,
        );
        dir.write(
            "node_modules/next/package.json",
            r#"{
              "name": "next",
              "exports": {
                "./navigation": {
                  "types": "./navigation.d.ts",
                  "default": "./navigation.js"
                }
              }
            }"#,
        );
        dir.write(
            "node_modules/next/navigation.d.ts",
            r#"export declare function useRouter(): { push(href: string): void; };
export declare function usePathname(): string;
"#,
        );

        let dialog_filtered =
            lookup_package_api_in_root(&dir.path, "@radix-ui/react-dialog", Some("DialogProps"))
                .unwrap();
        assert!(dialog_filtered.contains("node_modules/@radix-ui/react-dialog/dist/index.d.ts"));
        assert!(dialog_filtered.contains("onOpenChange"));
        assert!(!dialog_filtered.contains("Trigger"));

        let next_nav = lookup_package_api_in_root(&dir.path, "next/navigation", None).unwrap();
        assert!(next_nav.contains("node_modules/next/navigation.d.ts"));
        assert!(next_nav.contains("useRouter"));
        assert!(next_nav.contains("usePathname"));
    }

    #[test]
    fn lookup_package_api_resolves_local_shadcn_component_and_handles_non_node_repo() {
        let web_dir = TempDir::new("pkg_api_shadcn");
        web_dir.write(
            "components.json",
            r#"{
              "aliases": {
                "ui": "@/components/ui"
              }
            }"#,
        );
        web_dir.write(
            "src/components/ui/button.tsx",
            r#"import * as React from "react";
export interface ButtonProps {
  variant?: "default" | "destructive" | "outline";
  size?: "default" | "sm" | "lg";
}
export function Button({ variant, size }: ButtonProps) {
  return null;
}
"#,
        );

        let button_api = lookup_package_api_in_root(&web_dir.path, "shadcn/button", None).unwrap();
        assert!(button_api.contains("src/components/ui/button.tsx"));
        assert!(button_api.contains("ButtonProps"));
        assert!(button_api.contains("variant"));

        let py_dir = TempDir::new("pkg_api_python");
        py_dir.write("pyproject.toml", "[project]\nname = \"demo\"\n");
        let missing = lookup_package_api_in_root(&py_dir.path, "fastapi", None).unwrap();
        assert!(missing.contains("No local API definitions found for 'fastapi'"));
        assert!(missing.contains("Checked:"));

        assert!(lookup_package_api_in_root(&py_dir.path, "../secret", None).is_err());
    }

    #[test]
    fn apply_text_replacement_handles_exact_fallback_ambiguous_and_mismatch_recovery() {
        // Exact match
        let original = "fn main() {\n    let x = 1;\n    println!(\"{}\", x);\n}\n";
        let (exact_out, count) =
            apply_text_replacement(original, "let x = 1;", "let x = 2;").unwrap();
        assert_eq!(count, 1);
        assert!(exact_out.contains("let x = 2;"));

        // Unique whitespace-normalized fallback with re-indentation
        let (fallback_out, fb_count) = apply_text_replacement(
            original,
            "let x = 1;\nprintln!(\"{}\", x);",
            "let x = 42;\nprintln!(\"value: {}\", x);",
        )
        .unwrap();
        assert_eq!(fb_count, 1);
        assert!(fallback_out.contains("    let x = 42;\n    println!(\"value: {}\", x);"));

        // Ambiguous whitespace-normalized fallback (6-space target does not match 4-space/2-space exactly)
        let dup_file = "fn a() {\n    return 1;\n}\nfn b() {\n  return 1;\n}\n";
        let ambig_err =
            apply_text_replacement(dup_file, "      return 1;", "      return 2;").unwrap_err();
        assert!(ambig_err.contains("matched 2 locations"));

        // Mismatch recovery with closest lines & snippet
        let mismatch_err =
            apply_text_replacement(original, "let x = 999;\nprintln!(\"{}\", x);", "let x = 0;")
                .unwrap_err();
        assert!(mismatch_err.contains("Closest match found around lines"));
        assert!(mismatch_err.contains("let x = 1;"));
    }

    #[test]
    fn apply_multi_edit_applies_sequential_edits_and_builds_unified_diff() {
        let original = "import { useState } from 'react';\n\nexport function Counter() {\n  const [count, setCount] = useState(0);\n  return <button>{count}</button>;\n}\n";
        let edits = vec![
            FileEditOperation {
                target_text: "useState(0)".to_string(),
                replacement_text: "useState(10)".to_string(),
            },
            FileEditOperation {
                target_text: "<button>{count}</button>".to_string(),
                replacement_text: "<button type=\"button\">{count}</button>".to_string(),
            },
        ];

        let (updated, total) = apply_multi_edit_to_content(original, &edits).unwrap();
        assert_eq!(total, 2);
        assert!(updated.contains("useState(10)"));
        assert!(updated.contains("<button type=\"button\">{count}</button>"));

        let diff = build_unified_diff("src/Counter.tsx", original, &updated);
        assert!(diff.contains("-  const [count, setCount] = useState(0);"));
        assert!(diff.contains("+  const [count, setCount] = useState(10);"));
        assert!(diff.contains("+  return <button type=\"button\">{count}</button>;"));
    }
}
