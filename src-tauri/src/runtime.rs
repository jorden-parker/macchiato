use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio::time::{timeout, Duration};

use crate::state::{AppState, ManagedRuntimeProcess, ManagedRuntimeStatus};

pub const MAX_RUNTIME_LOG_LINES: usize = 160;
const MAX_MODEL_TAG_LEN: usize = 200;
const SHUTDOWN_WAIT_TIMEOUT: Duration = Duration::from_secs(2);

static ACTIVE_RUNTIME_GEN: AtomicU64 = AtomicU64::new(0);
static NEXT_RUNTIME_GEN: AtomicU64 = AtomicU64::new(1);
static RUNTIME_EXIT_WAITER: OnceLock<Mutex<Option<(u64, oneshot::Receiver<()>)>>> = OnceLock::new();

fn runtime_exit_waiter() -> &'static Mutex<Option<(u64, oneshot::Receiver<()>)>> {
    RUNTIME_EXIT_WAITER.get_or_init(|| Mutex::new(None))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledRuntimesReport {
    pub ollama: bool,
    pub mlx: bool,
    pub llama_cpp: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeLaunchRequest {
    pub backend: String, // "ollama" | "mlx" | "llama_cpp"
    pub model: String,
    pub port: u16,
    pub context_window: u32,
    #[serde(default)]
    pub model_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatusSnapshot {
    pub status: ManagedRuntimeStatus,
    pub logs: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeLogEventPayload {
    pub stream: String,
    pub line: String,
    pub replace_last: bool,
}

static ANSI_ESCAPE_REGEX: OnceLock<Regex> = OnceLock::new();

fn ansi_escape_regex() -> &'static Regex {
    ANSI_ESCAPE_REGEX.get_or_init(|| {
        Regex::new(r"\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))")
            .expect("valid ANSI escape regex")
    })
}

/// Strips ANSI CSI and OSC escape sequences from runtime log output.
pub fn strip_ansi_codes(input: &str) -> String {
    ansi_escape_regex().replace_all(input, "").into_owned()
}

fn clean_log_segment(bytes: &[u8]) -> Option<String> {
    let raw = String::from_utf8_lossy(bytes);
    let stripped = strip_ansi_codes(&raw);
    let trimmed_end = stripped.trim_end_matches(|c: char| c.is_control());
    let cleaned = trimmed_end.trim_start_matches(|c: char| c.is_control() && c != '\t');
    if cleaned.trim().is_empty() {
        None
    } else {
        Some(cleaned.to_string())
    }
}

/// Splits raw process output into cleaned lines and carriage-return progress updates.
///
/// Segments ending in `\r` (not `\r\n`) emit `(line, true)` so progress bars
/// update in place; segments ending in `\n` or `\r\n` emit `(line, false)`.
pub fn split_progress_chunks(buffer: &mut Vec<u8>) -> Vec<(String, bool)> {
    let mut results = Vec::new();
    let mut start = 0;
    let mut i = 0;

    while i < buffer.len() {
        let byte = buffer[i];
        if byte == b'\n' || byte == b'\r' {
            let is_crlf = byte == b'\r' && buffer.get(i + 1).copied() == Some(b'\n');
            let is_cr = byte == b'\r' && !is_crlf;
            if let Some(cleaned) = clean_log_segment(&buffer[start..i]) {
                results.push((cleaned, is_cr));
            }
            i += if is_crlf { 2 } else { 1 };
            start = i;
        } else {
            i += 1;
        }
    }

    if start > 0 {
        buffer.drain(..start);
    }

    results
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeCommandSpec {
    pub binary_name: String,
    pub args: Vec<String>,
    pub env_vars: Vec<(String, String)>,
    pub base_url: String,
    pub command_preview: String,
}

fn common_macos_bin_dirs() -> Vec<PathBuf> {
    let mut dirs = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        PathBuf::from("/usr/bin"),
    ];

    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        dirs.push(home.join(".local/bin"));
        dirs.push(home.join(".pyenv/shims"));
        dirs.push(home.join("miniconda3/bin"));
        dirs.push(home.join("anaconda3/bin"));
        dirs.push(home.join(".venv/bin"));
    }

    dirs.push(PathBuf::from("/opt/homebrew/opt/python/libexec/bin"));
    dirs
}

fn is_executable_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .map(|meta| meta.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }

    #[cfg(not(unix))]
    {
        true
    }
}

/// Discovers a runtime binary on `PATH` or common macOS / Apple Silicon install directories.
pub fn resolve_binary_path(binary_name: &str) -> Option<PathBuf> {
    let trimmed = binary_name.trim();
    if trimmed.is_empty() || trimmed.contains('/') || trimmed.contains('\\') {
        return None;
    }

    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(trimmed);
            if is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }

    for dir in common_macos_bin_dirs() {
        let candidate = dir.join(trimmed);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }

    None
}

fn augmented_path_for_binary(binary_path: &Path) -> OsString {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(parent) = binary_path.parent() {
        dirs.push(parent.to_path_buf());
    }
    if let Some(existing) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&existing) {
            if !dirs.contains(&dir) {
                dirs.push(dir);
            }
        }
    }
    for dir in common_macos_bin_dirs() {
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    std::env::join_paths(dirs).unwrap_or_else(|_| std::env::var_os("PATH").unwrap_or_default())
}

fn install_hint_for_binary(binary_name: &str) -> String {
    match binary_name {
        "ollama" => {
            "ollama not found. Install from https://ollama.com or via 'brew install ollama'."
                .to_string()
        }
        "mlx_lm.server" => "mlx_lm.server not found. Install via 'pip install mlx-lm'.".to_string(),
        "llama-server" => {
            "llama-server not found. Install via 'brew install llama.cpp'.".to_string()
        }
        other => format!(
            "{} not found on PATH or standard macOS install directories.",
            other
        ),
    }
}

pub fn validate_model_tag(model: &str) -> Result<String, String> {
    let trimmed = model.trim();
    if trimmed.is_empty() {
        return Err("Model name cannot be empty.".to_string());
    }
    if trimmed.chars().count() > MAX_MODEL_TAG_LEN {
        return Err(format!(
            "Model name exceeds maximum length of {} characters.",
            MAX_MODEL_TAG_LEN
        ));
    }
    if trimmed.starts_with('-') {
        return Err("Model name cannot start with '-'.".to_string());
    }
    if trimmed.contains("..") {
        return Err("Model name cannot contain '..'.".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '/' | '-'))
    {
        return Err(
            "Model name contains invalid characters. Allowed: ASCII letters, digits, '.', '_', ':', '/', '-'."
                .to_string(),
        );
    }

    Ok(trimmed.to_string())
}

pub fn validate_port(port: u16) -> Result<u16, String> {
    if port < 1024 {
        return Err(format!(
            "Port {} is invalid. Local runtime port must be between 1024 and 65535.",
            port
        ));
    }
    Ok(port)
}

pub fn validate_gguf_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("GGUF model path cannot be empty.".to_string());
    }
    if trimmed.contains('\0') {
        return Err("GGUF model path contains an invalid NUL byte.".to_string());
    }

    let expanded = if trimmed == "~" || trimmed.starts_with("~/") {
        let home = std::env::var("HOME")
            .map_err(|_| "Cannot expand '~/' because HOME is not set.".to_string())?;
        if trimmed == "~" {
            PathBuf::from(home)
        } else {
            PathBuf::from(home).join(&trimmed[2..])
        }
    } else {
        PathBuf::from(trimmed)
    };

    if !expanded.is_file() {
        return Err(format!(
            "GGUF model file does not exist: {}",
            expanded.display()
        ));
    }

    Ok(expanded)
}

pub fn build_runtime_command_spec(
    request: &RuntimeLaunchRequest,
) -> Result<RuntimeCommandSpec, String> {
    let port = validate_port(request.port)?;
    let port_str = port.to_string();
    let backend = request.backend.trim();

    match backend {
        "ollama" => {
            let _model = validate_model_tag(&request.model)?;
            Ok(RuntimeCommandSpec {
                binary_name: "ollama".to_string(),
                args: vec!["serve".to_string()],
                env_vars: vec![
                    ("OLLAMA_HOST".to_string(), format!("127.0.0.1:{}", port)),
                    ("OLLAMA_FLASH_ATTENTION".to_string(), "1".to_string()),
                    ("OLLAMA_KV_CACHE_TYPE".to_string(), "q8_0".to_string()),
                ],
                base_url: format!("http://127.0.0.1:{}/v1", port),
                command_preview: format!(
                    "OLLAMA_HOST=127.0.0.1:{} OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=q8_0 ollama serve",
                    port
                ),
            })
        }
        "mlx" => {
            let model = validate_model_tag(&request.model)?;
            Ok(RuntimeCommandSpec {
                binary_name: "mlx_lm.server".to_string(),
                args: vec![
                    "--model".to_string(),
                    model.clone(),
                    "--host".to_string(),
                    "127.0.0.1".to_string(),
                    "--port".to_string(),
                    port_str,
                ],
                env_vars: Vec::new(),
                base_url: format!("http://127.0.0.1:{}/v1", port),
                command_preview: format!(
                    "mlx_lm.server --model {} --host 127.0.0.1 --port {}",
                    model, port
                ),
            })
        }
        "llama_cpp" => {
            if !request.model.trim().is_empty() {
                validate_model_tag(&request.model)?;
            }
            if request.context_window == 0 {
                return Err("Context window must be greater than 0 for llama_cpp.".to_string());
            }
            let raw_path = request.model_path.as_deref().ok_or_else(|| {
                "llama_cpp backend requires a local GGUF file path (modelPath).".to_string()
            })?;
            let gguf_path = validate_gguf_path(raw_path)?;
            let path_str = gguf_path.to_string_lossy().to_string();
            let ctx = request.context_window;
            let ctx_str = ctx.to_string();

            Ok(RuntimeCommandSpec {
                binary_name: "llama-server".to_string(),
                args: vec![
                    "-m".to_string(),
                    path_str.clone(),
                    "--host".to_string(),
                    "127.0.0.1".to_string(),
                    "--port".to_string(),
                    port_str,
                    "-c".to_string(),
                    ctx_str,
                    "--cache-reuse".to_string(),
                    "256".to_string(),
                ],
                env_vars: Vec::new(),
                base_url: format!("http://127.0.0.1:{}/v1", port),
                command_preview: format!(
                    "llama-server -m {} --host 127.0.0.1 --port {} -c {} --cache-reuse 256",
                    path_str, port, ctx
                ),
            })
        }
        other => Err(format!(
            "Unsupported runtime backend '{}'. Only 'ollama', 'mlx', and 'llama_cpp' can be launched directly.",
            other
        )),
    }
}

#[tauri::command]
pub fn detect_installed_runtimes() -> InstalledRuntimesReport {
    InstalledRuntimesReport {
        ollama: resolve_binary_path("ollama").is_some(),
        mlx: resolve_binary_path("mlx_lm.server").is_some(),
        llama_cpp: resolve_binary_path("llama-server").is_some(),
    }
}

#[tauri::command]
pub fn get_local_runtime_status(
    state: State<'_, AppState>,
) -> Result<RuntimeStatusSnapshot, String> {
    let status = state
        .managed_runtime
        .lock()
        .map_err(|_| "Managed runtime lock poisoned".to_string())?
        .as_ref()
        .map(|proc| proc.status.clone())
        .unwrap_or_default();
    let logs = state
        .runtime_logs
        .lock()
        .map_err(|_| "Runtime logs lock poisoned".to_string())?
        .iter()
        .cloned()
        .collect();

    Ok(RuntimeStatusSnapshot { status, logs })
}

#[tauri::command]
pub async fn start_local_runtime(
    request: RuntimeLaunchRequest,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<ManagedRuntimeStatus, String> {
    let spec = build_runtime_command_spec(&request)?;
    let binary_path = resolve_binary_path(&spec.binary_name)
        .ok_or_else(|| install_hint_for_binary(&spec.binary_name))?;

    stop_existing_runtime(&state).await?;

    let active_pull = {
        let guard = state
            .managed_runtime
            .lock()
            .map_err(|_| "Managed runtime lock poisoned".to_string())?;
        guard
            .as_ref()
            .and_then(|proc| proc.status.pulling_model.clone())
    };

    let display_model = resolve_display_model(&request);
    if let Ok(mut logs) = state.runtime_logs.lock() {
        logs.clear();
    }

    let startup_message = match request.backend.trim() {
        "mlx" => format!(
            "Starting mlx_lm.server for {} on 127.0.0.1:{} (first launch downloads weights from Hugging Face)...",
            display_model, request.port
        ),
        "ollama" => format!(
            "Starting Ollama server on 127.0.0.1:{} with Flash Attention & q8_0 KV cache...",
            request.port
        ),
        "llama_cpp" => format!(
            "Starting llama-server on 127.0.0.1:{}...",
            request.port
        ),
        other => format!("Starting {} on 127.0.0.1:{}...", other, request.port),
    };
    emit_runtime_log(&app, "system", &startup_message, false);

    let mut command = Command::new(&binary_path);
    command
        .args(&spec.args)
        .env("PATH", augmented_path_for_binary(&binary_path))
        .env("PYTHONUNBUFFERED", "1")
        .envs(spec.env_vars.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = command
        .spawn()
        .map_err(|err| format!("Failed to start {}: {}", spec.binary_name, err))?;

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
    let (done_tx, done_rx) = oneshot::channel::<()>();
    let run_gen = NEXT_RUNTIME_GEN.fetch_add(1, Ordering::SeqCst);
    ACTIVE_RUNTIME_GEN.store(run_gen, Ordering::SeqCst);

    if let Ok(mut waiter) = runtime_exit_waiter().lock() {
        *waiter = Some((run_gen, done_rx));
    }

    let status = ManagedRuntimeStatus {
        running: true,
        backend: Some(request.backend.trim().to_string()),
        model: Some(display_model),
        base_url: Some(spec.base_url.clone()),
        command_preview: Some(spec.command_preview.clone()),
        pulling_model: active_pull,
        last_error: None,
    };

    {
        let mut guard = state
            .managed_runtime
            .lock()
            .map_err(|_| "Managed runtime lock poisoned".to_string())?;
        *guard = Some(ManagedRuntimeProcess {
            status: status.clone(),
            shutdown_sender: Some(shutdown_tx),
        });
    }

    let _ = spawn_log_reader(stdout, "stdout", app.clone(), None);
    let _ = spawn_log_reader(stderr, "stderr", app.clone(), None);

    let app_for_monitor = app.clone();
    tokio::spawn(async move {
        let mut was_shutdown = false;
        let exit_result = tokio::select! {
            _ = &mut shutdown_rx => {
                was_shutdown = true;
                let _ = child.kill().await;
                child.wait().await
            }
            res = child.wait() => res,
        };

        let _ = done_tx.send(());

        if was_shutdown || ACTIVE_RUNTIME_GEN.load(Ordering::SeqCst) != run_gen {
            return;
        }

        let error_message = match exit_result {
            Ok(exit_status) if exit_status.success() => None,
            Ok(exit_status) => Some(format!(
                "Local runtime exited unexpectedly ({}).",
                exit_status
            )),
            Err(err) => Some(format!("Failed waiting on local runtime process: {}", err)),
        };

        let monitor_state = app_for_monitor.state::<AppState>();
        let updated_status = {
            if let Ok(mut guard) = monitor_state.managed_runtime.lock() {
                if let Some(ref mut proc) = *guard {
                    proc.status.running = false;
                    proc.status.last_error = error_message;
                    proc.shutdown_sender = None;
                    Some(proc.status.clone())
                } else {
                    None
                }
            } else {
                None
            }
        };

        if let Some(new_status) = updated_status {
            let _ = app_for_monitor.emit("runtime-process-status", new_status);
        }
    });

    let _ = app.emit("runtime-process-status", status.clone());
    Ok(status)
}

#[tauri::command]
pub async fn stop_local_runtime(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<ManagedRuntimeStatus, String> {
    stop_existing_runtime(&state).await?;

    let default_status = ManagedRuntimeStatus::default();
    let _ = app.emit("runtime-process-status", default_status.clone());
    Ok(default_status)
}

#[tauri::command]
pub async fn pull_ollama_model(
    model: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let validated_model = validate_model_tag(&model)?;
    let ollama_path =
        resolve_binary_path("ollama").ok_or_else(|| install_hint_for_binary("ollama"))?;

    let status_while_pulling = {
        let mut guard = state
            .managed_runtime
            .lock()
            .map_err(|_| "Managed runtime lock poisoned".to_string())?;
        if let Some(ref existing) = *guard {
            if existing.status.pulling_model.is_some() {
                return Err("An Ollama model pull is already in progress.".to_string());
            }
        }
        match *guard {
            Some(ref mut proc) => {
                proc.status.pulling_model = Some(validated_model.clone());
                proc.status.last_error = None;
                proc.status.clone()
            }
            None => {
                let status = ManagedRuntimeStatus {
                    pulling_model: Some(validated_model.clone()),
                    ..Default::default()
                };
                *guard = Some(ManagedRuntimeProcess {
                    status: status.clone(),
                    shutdown_sender: None,
                });
                status
            }
        }
    };
    let _ = app.emit("runtime-process-status", status_while_pulling);
    emit_runtime_log(
        &app,
        "system",
        &format!("Pulling Ollama model '{}'...", validated_model),
        false,
    );

    let spawn_result = Command::new(&ollama_path)
        .arg("pull")
        .arg(&validated_model)
        .env("PATH", augmented_path_for_binary(&ollama_path))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn();

    let result: Result<String, String> = match spawn_result {
        Ok(mut child) => {
            let stdout = child.stdout.take();
            let stderr = child.stderr.take();
            let tail_lines = Arc::new(Mutex::new(VecDeque::<String>::new()));

            let out_handle =
                spawn_log_reader(stdout, "stdout", app.clone(), Some(tail_lines.clone()));
            let err_handle =
                spawn_log_reader(stderr, "stderr", app.clone(), Some(tail_lines.clone()));

            let (wait_res, _, _) = tokio::join!(child.wait(), out_handle, err_handle);
            match wait_res {
                Ok(exit_status) if exit_status.success() => {
                    Ok(format!("Pulled Ollama model '{}'.", validated_model))
                }
                Ok(exit_status) => {
                    let tail = format_tail_lines(&tail_lines);
                    if tail.is_empty() {
                        Err(format!(
                            "Failed to pull Ollama model '{}' ({}).",
                            validated_model, exit_status
                        ))
                    } else {
                        Err(format!(
                            "Failed to pull Ollama model '{}' ({}):\n{}",
                            validated_model, exit_status, tail
                        ))
                    }
                }
                Err(err) => Err(format!(
                    "Failed waiting for 'ollama pull {}': {}",
                    validated_model, err
                )),
            }
        }
        Err(err) => Err(format!(
            "Failed to start 'ollama pull {}': {}",
            validated_model, err
        )),
    };

    let pull_error = result.as_ref().err().cloned();
    let final_status = {
        let mut guard = state
            .managed_runtime
            .lock()
            .map_err(|_| "Managed runtime lock poisoned".to_string())?;
        match guard.take() {
            Some(mut proc) => {
                proc.status.pulling_model = None;
                if let Some(ref err_msg) = pull_error {
                    proc.status.last_error = Some(err_msg.clone());
                }
                if proc.status.running || proc.status.last_error.is_some() {
                    let status = proc.status.clone();
                    *guard = Some(proc);
                    status
                } else {
                    ManagedRuntimeStatus::default()
                }
            }
            None => ManagedRuntimeStatus::default(),
        }
    };
    let _ = app.emit("runtime-process-status", final_status);
    match &result {
        Ok(msg) => emit_runtime_log(&app, "system", msg, false),
        Err(_) => emit_runtime_log(
            &app,
            "system",
            &format!("Failed to pull Ollama model '{}'.", validated_model),
            false,
        ),
    }

    result
}

pub fn shutdown_managed_runtime_on_exit(state: &AppState) {
    ACTIVE_RUNTIME_GEN.store(0, Ordering::SeqCst);
    if let Ok(mut guard) = state.managed_runtime.lock() {
        if let Some(mut proc) = guard.take() {
            if let Some(sender) = proc.shutdown_sender.take() {
                let _ = sender.send(());
            }
        }
    }
    if let Ok(mut waiter) = runtime_exit_waiter().lock() {
        *waiter = None;
    }
}

async fn stop_existing_runtime(state: &AppState) -> Result<(), String> {
    ACTIVE_RUNTIME_GEN.store(0, Ordering::SeqCst);

    let sender = {
        let mut guard = state
            .managed_runtime
            .lock()
            .map_err(|_| "Managed runtime lock poisoned".to_string())?;
        guard
            .take()
            .and_then(|mut proc| proc.shutdown_sender.take())
    };

    let exit_rx = runtime_exit_waiter()
        .lock()
        .ok()
        .and_then(|mut waiter| waiter.take().map(|(_, rx)| rx));

    if let Some(tx) = sender {
        let _ = tx.send(());
        if let Some(rx) = exit_rx {
            let _ = timeout(SHUTDOWN_WAIT_TIMEOUT, rx).await;
        }
    }

    Ok(())
}

fn resolve_display_model(request: &RuntimeLaunchRequest) -> String {
    let trimmed = request.model.trim();
    if !trimmed.is_empty() {
        return trimmed.to_string();
    }
    request
        .model_path
        .as_deref()
        .and_then(|p| Path::new(p).file_name())
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "local-model".to_string())
}

fn append_runtime_log(app: &AppHandle, stream: &str, line: &str, replace_last: bool) {
    let prefix = format!("[{}] ", stream);
    let formatted = format!("{}{}", prefix, line);
    let state = app.state::<AppState>();
    if let Ok(mut logs) = state.runtime_logs.lock() {
        if replace_last {
            if let Some(last) = logs.back_mut() {
                if last.starts_with(&prefix) && !last.starts_with("[macchiato]") {
                    *last = formatted;
                    return;
                }
            }
        }
        if logs.len() >= MAX_RUNTIME_LOG_LINES {
            logs.pop_front();
        }
        logs.push_back(formatted);
    };
}

fn emit_runtime_log(app: &AppHandle, stream: &str, line: &str, replace_last: bool) {
    append_runtime_log(app, stream, line, replace_last);
    let _ = app.emit(
        "runtime-process-log",
        RuntimeLogEventPayload {
            stream: stream.to_string(),
            line: line.to_string(),
            replace_last,
        },
    );
}

fn push_tail_line(
    tail_capture: &Option<Arc<Mutex<VecDeque<String>>>>,
    stream_name: &str,
    line: &str,
    replace_last: bool,
) {
    let Some(ref tail) = tail_capture else {
        return;
    };
    if line.trim().is_empty() {
        return;
    }
    let prefix = format!("[{}] ", stream_name);
    let formatted = format!("{}{}", prefix, line);
    if let Ok(mut buf) = tail.lock() {
        if replace_last {
            if let Some(last) = buf.back_mut() {
                if last.starts_with(&prefix) {
                    *last = formatted;
                    return;
                }
            }
        }
        if buf.len() >= 8 {
            buf.pop_front();
        }
        buf.push_back(formatted);
    }
}

fn spawn_log_reader<R>(
    stream: Option<R>,
    stream_name: &'static str,
    app: AppHandle,
    tail_capture: Option<Arc<Mutex<VecDeque<String>>>>,
) -> JoinHandle<()>
where
    R: AsyncRead + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        let Some(mut reader_stream) = stream else {
            return;
        };
        let mut buffer = Vec::with_capacity(2048);
        let mut chunk = [0u8; 2048];
        let mut in_progress_cr = false;

        loop {
            match reader_stream.read(&mut chunk).await {
                Ok(0) => break,
                Ok(n) => {
                    buffer.extend_from_slice(&chunk[..n]);
                    for (line, is_cr) in split_progress_chunks(&mut buffer) {
                        let effective_replace_last = in_progress_cr;
                        in_progress_cr = is_cr;
                        push_tail_line(&tail_capture, stream_name, &line, effective_replace_last);
                        emit_runtime_log(&app, stream_name, &line, effective_replace_last);
                    }
                }
                Err(_) => break,
            }
        }

        if !buffer.is_empty() {
            if let Some(line) = clean_log_segment(&buffer) {
                let effective_replace_last = in_progress_cr;
                push_tail_line(&tail_capture, stream_name, &line, effective_replace_last);
                emit_runtime_log(&app, stream_name, &line, effective_replace_last);
            }
        }
    })
}

fn format_tail_lines(tail: &Arc<Mutex<VecDeque<String>>>) -> String {
    tail.lock()
        .map(|buf| buf.iter().cloned().collect::<Vec<String>>().join("\n"))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn create_temp_gguf_file() -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("macchiato-test-model-{}.gguf", nanos));
        File::create(&path).unwrap();
        path
    }

    #[test]
    fn validates_model_tags_and_rejects_injections() {
        assert_eq!(
            validate_model_tag("  qwen2.5-coder:7b  ").unwrap(),
            "qwen2.5-coder:7b"
        );
        assert_eq!(
            validate_model_tag("mlx-community/Qwen2.5-Coder-7B-Instruct-4bit").unwrap(),
            "mlx-community/Qwen2.5-Coder-7B-Instruct-4bit"
        );
        assert_eq!(
            validate_model_tag("llama3.2_3b-instruct:latest").unwrap(),
            "llama3.2_3b-instruct:latest"
        );

        assert!(validate_model_tag("").is_err());
        assert!(validate_model_tag("   ").is_err());
        assert!(validate_model_tag("-evil-flag").is_err());
        assert!(validate_model_tag("foo/../bar").is_err());
        assert!(validate_model_tag("qwen; rm -rf /").is_err());
        assert!(validate_model_tag("qwen$(whoami)").is_err());
        assert!(validate_model_tag("qwen`id`").is_err());
        assert!(validate_model_tag("qwen | cat").is_err());
        assert!(validate_model_tag(&"a".repeat(MAX_MODEL_TAG_LEN + 1)).is_err());
    }

    #[test]
    fn validates_ports_strictly() {
        assert_eq!(validate_port(1024).unwrap(), 1024);
        assert_eq!(validate_port(11434).unwrap(), 11434);
        assert_eq!(validate_port(65535).unwrap(), 65535);

        assert!(validate_port(0).is_err());
        assert!(validate_port(80).is_err());
        assert!(validate_port(1023).is_err());
    }

    #[test]
    fn builds_ollama_command_spec() {
        let req = RuntimeLaunchRequest {
            backend: "ollama".to_string(),
            model: "qwen2.5-coder:7b".to_string(),
            port: 11434,
            context_window: 32768,
            model_path: None,
        };
        let spec = build_runtime_command_spec(&req).unwrap();
        assert_eq!(spec.binary_name, "ollama");
        assert_eq!(spec.args, vec!["serve"]);
        assert_eq!(
            spec.env_vars,
            vec![
                ("OLLAMA_HOST".to_string(), "127.0.0.1:11434".to_string()),
                ("OLLAMA_FLASH_ATTENTION".to_string(), "1".to_string()),
                ("OLLAMA_KV_CACHE_TYPE".to_string(), "q8_0".to_string()),
            ]
        );
        assert_eq!(spec.base_url, "http://127.0.0.1:11434/v1");
        assert_eq!(
            spec.command_preview,
            "OLLAMA_HOST=127.0.0.1:11434 OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=q8_0 ollama serve"
        );
    }

    #[test]
    fn builds_mlx_command_spec() {
        let req = RuntimeLaunchRequest {
            backend: "mlx".to_string(),
            model: "mlx-community/Qwen2.5-Coder-7B-Instruct-4bit".to_string(),
            port: 8080,
            context_window: 32768,
            model_path: None,
        };
        let spec = build_runtime_command_spec(&req).unwrap();
        assert_eq!(spec.binary_name, "mlx_lm.server");
        assert_eq!(
            spec.args,
            vec![
                "--model",
                "mlx-community/Qwen2.5-Coder-7B-Instruct-4bit",
                "--host",
                "127.0.0.1",
                "--port",
                "8080",
            ]
        );
        assert!(spec.env_vars.is_empty());
        assert_eq!(spec.base_url, "http://127.0.0.1:8080/v1");
        assert_eq!(
            spec.command_preview,
            "mlx_lm.server --model mlx-community/Qwen2.5-Coder-7B-Instruct-4bit --host 127.0.0.1 --port 8080"
        );
    }

    #[test]
    fn builds_llama_cpp_command_spec_and_validates_gguf_file() {
        let gguf_path = create_temp_gguf_file();
        let path_str = gguf_path.to_string_lossy().to_string();

        let req = RuntimeLaunchRequest {
            backend: "llama_cpp".to_string(),
            model: "qwen2.5-coder.gguf".to_string(),
            port: 8081,
            context_window: 16384,
            model_path: Some(path_str.clone()),
        };
        let spec = build_runtime_command_spec(&req).unwrap();
        assert_eq!(spec.binary_name, "llama-server");
        assert_eq!(
            spec.args,
            vec![
                "-m",
                path_str.as_str(),
                "--host",
                "127.0.0.1",
                "--port",
                "8081",
                "-c",
                "16384",
                "--cache-reuse",
                "256",
            ]
        );
        assert!(spec.env_vars.is_empty());
        assert_eq!(spec.base_url, "http://127.0.0.1:8081/v1");
        assert_eq!(
            spec.command_preview,
            format!(
                "llama-server -m {} --host 127.0.0.1 --port 8081 -c 16384 --cache-reuse 256",
                path_str
            )
        );

        let _ = std::fs::remove_file(&gguf_path);
    }

    #[test]
    fn rejects_unsupported_backend_and_missing_gguf() {
        let unsupported = RuntimeLaunchRequest {
            backend: "vllm".to_string(),
            model: "qwen".to_string(),
            port: 8000,
            context_window: 8192,
            model_path: None,
        };
        let err = build_runtime_command_spec(&unsupported).unwrap_err();
        assert!(err.contains("ollama") && err.contains("mlx") && err.contains("llama_cpp"));

        let missing_gguf = RuntimeLaunchRequest {
            backend: "llama_cpp".to_string(),
            model: "local".to_string(),
            port: 8081,
            context_window: 8192,
            model_path: Some("/nonexistent/path/to/model.gguf".to_string()),
        };
        assert!(build_runtime_command_spec(&missing_gguf).is_err());
    }

    #[test]
    fn strips_ansi_csi_and_osc_sequences() {
        let colored = "\x1b[32mINFO\x1b[0m: Server listening on \x1b[1;4m127.0.0.1:8080\x1b[0m";
        assert_eq!(
            strip_ansi_codes(colored),
            "INFO: Server listening on 127.0.0.1:8080"
        );

        let cursor_and_osc =
            "\x1b[?25l\x1b[2K\x1b[1G\x1b]0;ollama pull\x07pulling manifest\x1b]8;;https://ollama.com\x1b\\ link\x1b]8;;\x1b\\\x1b[?25h";
        assert_eq!(strip_ansi_codes(cursor_and_osc), "pulling manifest link");
    }

    #[test]
    fn splits_newlines_crlf_and_carriage_return_progress_updates() {
        let mut buf = b"line one\nline two\r\n\x1b[2K   \r\npulling manifest\rpulling 8704... 42%\rpulling 8704... 100%\n".to_vec();
        let chunks = split_progress_chunks(&mut buf);
        assert_eq!(
            chunks,
            vec![
                ("line one".to_string(), false),
                ("line two".to_string(), false),
                ("pulling manifest".to_string(), true),
                ("pulling 8704... 42%".to_string(), true),
                ("pulling 8704... 100%".to_string(), false),
            ]
        );
        assert!(buf.is_empty());
    }

    #[test]
    fn handles_partial_multi_chunk_lines_and_split_utf8() {
        // "Fetching ⏳\n" where "⏳" (0xE2 0x8F 0xB3) is split across two chunks.
        let full = "Fetching ⏳\nDone\x00\n".as_bytes();
        let split_at = "Fetching ".len() + 2; // cuts inside 3-byte UTF-8 char

        let mut buf = Vec::new();
        buf.extend_from_slice(&full[..split_at]);
        let first = split_progress_chunks(&mut buf);
        assert!(first.is_empty());
        assert_eq!(buf.len(), split_at);

        buf.extend_from_slice(&full[split_at..]);
        let second = split_progress_chunks(&mut buf);
        assert_eq!(
            second,
            vec![
                ("Fetching ⏳".to_string(), false),
                ("Done".to_string(), false),
            ]
        );
        assert!(buf.is_empty());
    }
}
