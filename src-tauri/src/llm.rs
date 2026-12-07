use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State};
use tokio::sync::oneshot;

use crate::security::validate_local_runtime_url;
use crate::state::AppState;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeHealthReport {
    pub connected: bool,
    pub base_url: String,
    pub models: Vec<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatStreamRequest {
    pub request_id: String,
    pub base_url: String,
    #[serde(default)]
    pub backend: Option<String>,
    pub model: String,
    pub temperature: f32,
    pub context_window: u32,
    pub max_tokens: u32,
    pub disable_thinking: bool,
    pub messages: Vec<Value>,
    pub tools: Vec<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatOnceRequest {
    pub base_url: String,
    #[serde(default)]
    pub backend: Option<String>,
    pub model: String,
    pub temperature: f32,
    pub context_window: u32,
    pub max_tokens: u32,
    pub disable_thinking: bool,
    pub messages: Vec<Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StreamChunkPayload {
    request_id: String,
    content_delta: Option<String>,
    reasoning_delta: Option<String>,
    tool_call_deltas: Option<Vec<Value>>,
    finish_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StreamFinishedPayload {
    request_id: String,
    cancelled: bool,
    error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct OllamaTimingStats {
    prompt_eval_count: u64,
    prompt_eval_duration_ns: u64,
    eval_count: u64,
    eval_duration_ns: u64,
}

fn resolve_backend(backend: Option<&str>, base_url: &str) -> &'static str {
    let normalized = backend.map(|value| value.trim().to_lowercase());
    match normalized.as_deref() {
        Some("ollama") => "ollama",
        Some("mlx") => "mlx",
        Some("llama_cpp") => "llama_cpp",
        Some("openai_compatible") => "openai_compatible",
        _ => {
            if base_url.contains(":11434") {
                "ollama"
            } else {
                "openai_compatible"
            }
        }
    }
}

fn apply_backend_options(
    payload: &mut Value,
    backend: &str,
    context_window: u32,
    disable_thinking: bool,
) {
    match backend {
        "ollama" => {
            payload["options"] = json!({
                "num_ctx": context_window,
            });
            payload["keep_alive"] = Value::String("30m".to_string());
            if disable_thinking {
                payload["think"] = Value::Bool(false);
            }
        }
        "mlx" => {
            if disable_thinking {
                payload["chat_template_kwargs"] = json!({
                    "enable_thinking": false,
                });
            }
        }
        "llama_cpp" => {
            payload["cache_prompt"] = Value::Bool(true);
            if disable_thinking {
                payload["chat_template_kwargs"] = json!({
                    "enable_thinking": false,
                });
            }
        }
        _ => {}
    }
}

pub fn build_chat_completion_payload(request: &ChatStreamRequest) -> Value {
    let backend = resolve_backend(request.backend.as_deref(), &request.base_url);

    let mut payload = json!({
        "model": request.model,
        "messages": request.messages,
        "temperature": request.temperature,
        "max_tokens": request.max_tokens,
        "stream": true,
    });

    if !request.tools.is_empty() {
        payload["tools"] = Value::Array(request.tools.clone());
        payload["tool_choice"] = Value::String("auto".to_string());
    }

    apply_backend_options(
        &mut payload,
        backend,
        request.context_window,
        request.disable_thinking,
    );

    payload
}

pub fn build_chat_once_payload(request: &ChatOnceRequest) -> Value {
    let backend = resolve_backend(request.backend.as_deref(), &request.base_url);

    let mut payload = json!({
        "model": request.model,
        "messages": request.messages,
        "temperature": request.temperature,
        "max_tokens": request.max_tokens,
        "stream": false,
    });

    apply_backend_options(
        &mut payload,
        backend,
        request.context_window,
        request.disable_thinking,
    );

    payload
}

/// Converts a validated runtime base URL (e.g. `http://localhost:11434/v1`) into an Ollama native `/api/<path>` URL.
pub fn ollama_native_api_url(validated_base_url: &str, path: &str) -> String {
    let trimmed = validated_base_url.trim_end_matches('/');
    let root = trimmed
        .strip_suffix("/v1")
        .unwrap_or(trimmed)
        .trim_end_matches('/');
    let clean_path = path.trim_start_matches('/');
    format!("{}/api/{}", root, clean_path)
}

/// Normalizes OpenAI-style messages for Ollama's native `/api/chat` schema:
/// - Ensures `content` is a string (`""` if missing or `null`).
/// - Parses stringified `tool_calls[].function.arguments` into JSON objects.
fn normalize_messages_for_ollama_native(messages: &[Value]) -> Vec<Value> {
    messages
        .iter()
        .map(|msg| {
            let mut cloned = msg.clone();
            if let Some(obj) = cloned.as_object_mut() {
                if obj.get("content").is_none_or(Value::is_null) {
                    obj.insert("content".to_string(), Value::String(String::new()));
                }
                if let Some(tool_calls) = obj.get_mut("tool_calls").and_then(Value::as_array_mut) {
                    for tc in tool_calls {
                        if let Some(func) = tc.get_mut("function").and_then(Value::as_object_mut) {
                            if let Some(args) = func.get_mut("arguments") {
                                if let Some(args_str) = args.as_str() {
                                    let parsed_obj = serde_json::from_str::<Value>(args_str)
                                        .ok()
                                        .filter(Value::is_object)
                                        .unwrap_or_else(|| json!({}));
                                    *args = parsed_obj;
                                } else if !args.is_object() {
                                    *args = json!({});
                                }
                            }
                        }
                    }
                }
            }
            cloned
        })
        .collect()
}

pub fn build_ollama_native_chat_payload(request: &ChatStreamRequest) -> Value {
    let mut payload = json!({
        "model": request.model,
        "messages": normalize_messages_for_ollama_native(&request.messages),
        "stream": true,
        "think": !request.disable_thinking,
        "keep_alive": "30m",
        "options": {
            "num_ctx": request.context_window,
            "temperature": request.temperature,
            "num_predict": request.max_tokens,
        }
    });

    if !request.tools.is_empty() {
        payload["tools"] = Value::Array(request.tools.clone());
    }

    payload
}

pub fn build_ollama_native_once_payload(request: &ChatOnceRequest) -> Value {
    json!({
        "model": request.model,
        "messages": normalize_messages_for_ollama_native(&request.messages),
        "stream": false,
        "think": !request.disable_thinking,
        "keep_alive": "30m",
        "options": {
            "num_ctx": request.context_window,
            "temperature": request.temperature,
            "num_predict": request.max_tokens,
        }
    })
}

fn localhost_ipv4_fallback(url: &str) -> Option<String> {
    let mut parsed = url::Url::parse(url).ok()?;
    if parsed
        .host_str()
        .is_some_and(|host| host.eq_ignore_ascii_case("localhost"))
    {
        parsed.set_host(Some("127.0.0.1")).ok()?;
        Some(parsed.to_string().trim_end_matches('/').to_string())
    } else {
        None
    }
}

async fn post_json_with_localhost_fallback(
    client: &reqwest::Client,
    primary_url: &str,
    fallback_url: Option<&str>,
    payload: &Value,
    timeout: Option<std::time::Duration>,
) -> Result<reqwest::Response, reqwest::Error> {
    let build_req = |url: &str| {
        let req = client.post(url).json(payload);
        if let Some(dur) = timeout {
            req.timeout(dur)
        } else {
            req
        }
    };

    match build_req(primary_url).send().await {
        Ok(resp) => Ok(resp),
        Err(first_err) => {
            if let Some(fb_url) = fallback_url {
                build_req(fb_url).send().await.or(Err(first_err))
            } else {
                Err(first_err)
            }
        }
    }
}

#[tauri::command]
pub async fn check_local_runtime(
    base_url: String,
    state: State<'_, AppState>,
) -> Result<RuntimeHealthReport, String> {
    let normalized = match validate_local_runtime_url(&base_url) {
        Ok(valid) => valid,
        Err(reason) => {
            return Ok(RuntimeHealthReport {
                connected: false,
                base_url,
                models: Vec::new(),
                error: Some(reason),
            });
        }
    };
    let models_url = format!("{}/models", normalized);

    let first_attempt = state
        .http_client
        .get(&models_url)
        .timeout(std::time::Duration::from_secs(3))
        .send()
        .await;

    let response_result = match first_attempt {
        Ok(resp) => Ok(resp),
        Err(first_err) => {
            if let Some(ipv4_base) = localhost_ipv4_fallback(&normalized) {
                let fallback_url = format!("{}/models", ipv4_base);
                state
                    .http_client
                    .get(&fallback_url)
                    .timeout(std::time::Duration::from_secs(3))
                    .send()
                    .await
                    .or(Err(first_err))
            } else {
                Err(first_err)
            }
        }
    };

    let report = match response_result {
        Ok(response) if response.status().is_success() => match response.json::<Value>().await {
            Ok(body) => {
                let models = body
                    .get("data")
                    .and_then(|value| value.as_array())
                    .map(|array| {
                        array
                            .iter()
                            .filter_map(|item| item.get("id").and_then(|id| id.as_str()))
                            .map(|id| id.to_string())
                            .collect::<Vec<String>>()
                    })
                    .unwrap_or_default();

                RuntimeHealthReport {
                    connected: true,
                    base_url: normalized,
                    models,
                    error: None,
                }
            }
            Err(err) => RuntimeHealthReport {
                connected: false,
                base_url: normalized,
                models: Vec::new(),
                error: Some(format!("Invalid runtime response: {}", err)),
            },
        },
        Ok(response) => RuntimeHealthReport {
            connected: false,
            base_url: normalized,
            models: Vec::new(),
            error: Some(format!("Runtime returned HTTP {}", response.status())),
        },
        Err(err) => RuntimeHealthReport {
            connected: false,
            base_url: normalized,
            models: Vec::new(),
            error: Some(format!("Could not reach local runtime: {}", err)),
        },
    };

    Ok(report)
}

#[derive(Default)]
struct StreamProgress {
    first_token_seen: bool,
    chunk_count: usize,
    content_chunks: usize,
    reasoning_chunks: usize,
    tool_chunks: usize,
    last_finish_reason: Option<String>,
}

impl StreamProgress {
    fn record_and_emit(
        &mut self,
        app: &AppHandle,
        chunk: StreamChunkPayload,
        started_at: &std::time::Instant,
    ) {
        let _ = app.emit("llm-stream-chunk", chunk.clone());
        self.chunk_count += 1;
        let has_content = chunk
            .content_delta
            .as_deref()
            .is_some_and(|s| !s.is_empty());
        let has_reasoning = chunk
            .reasoning_delta
            .as_deref()
            .is_some_and(|s| !s.is_empty());
        let has_tool = chunk
            .tool_call_deltas
            .as_ref()
            .is_some_and(|t| !t.is_empty());
        if has_content {
            self.content_chunks += 1;
        }
        if has_reasoning {
            self.reasoning_chunks += 1;
        }
        if has_tool {
            self.tool_chunks += 1;
        }
        if let Some(reason) = chunk.finish_reason.as_ref() {
            self.last_finish_reason = Some(reason.clone());
        }
        if !self.first_token_seen && (has_content || has_reasoning || has_tool) {
            self.first_token_seen = true;
            let kind = if has_tool {
                "tool call"
            } else if has_reasoning {
                "reasoning"
            } else {
                "response"
            };
            crate::runtime::emit_runtime_log(
                app,
                "llm",
                &format!(
                    "First {} chunk in {:.2}s — streaming...",
                    kind,
                    started_at.elapsed().as_secs_f64()
                ),
                false,
            );
        }
    }
}

const START_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

async fn wait_for_start<F: std::future::Future>(
    future: F,
    cancel: &mut oneshot::Receiver<()>,
    deadline: tokio::time::Instant,
) -> Result<Option<F::Output>, tokio::time::error::Elapsed> {
    tokio::select! {
        _ = cancel => Ok(None),
        result = tokio::time::timeout_at(deadline, future) => result.map(Some),
    }
}

async fn runtime_error_message(
    response: reqwest::Response,
    cancel: &mut oneshot::Receiver<()>,
    deadline: tokio::time::Instant,
) -> Option<String> {
    let status = response.status();
    match wait_for_start(response.text(), cancel, deadline).await {
        Ok(Some(Ok(body))) if !body.is_empty() => {
            Some(format!("Local runtime error ({status}): {body}"))
        }
        Ok(None) => None,
        _ => Some(format!("Local runtime error ({status})")),
    }
}

#[tauri::command]
pub async fn stream_chat_completion(
    request: ChatStreamRequest,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let validated_base_url = validate_local_runtime_url(&request.base_url)?;
    let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
    {
        let mut streams = state
            .active_streams
            .lock()
            .map_err(|_| "Active streams lock poisoned".to_string())?;
        streams.insert(request.request_id.clone(), cancel_tx);
    }

    let backend = resolve_backend(request.backend.as_deref(), &validated_base_url);
    let is_ollama_native = backend == "ollama";
    let (endpoint, fallback_endpoint, payload) = if is_ollama_native {
        let primary = ollama_native_api_url(&validated_base_url, "chat");
        let fallback = localhost_ipv4_fallback(&validated_base_url)
            .map(|ipv4_base| ollama_native_api_url(&ipv4_base, "chat"));
        (
            primary,
            fallback,
            build_ollama_native_chat_payload(&request),
        )
    } else {
        let primary = format!("{}/chat/completions", validated_base_url);
        let fallback = localhost_ipv4_fallback(&validated_base_url)
            .map(|ipv4_base| format!("{}/chat/completions", ipv4_base));
        (primary, fallback, build_chat_completion_payload(&request))
    };

    let started_at = std::time::Instant::now();
    let prompt_chars: usize = request.messages.iter().map(|m| m.to_string().len()).sum();
    let est_tokens = (prompt_chars as f64 / 3.8).ceil() as usize;
    crate::runtime::emit_runtime_log(
        &app,
        "llm",
        &format!(
            "POST {} (model={}, backend={}, {} msgs, ~{} est. tokens, {} tools, think={})",
            endpoint,
            request.model,
            backend,
            request.messages.len(),
            est_tokens,
            request.tools.len(),
            if request.disable_thinking {
                "off"
            } else {
                "on"
            }
        ),
        false,
    );

    let deadline = tokio::time::Instant::now() + START_TIMEOUT;
    let post = post_json_with_localhost_fallback(
        &state.http_client,
        &endpoint,
        fallback_endpoint.as_deref(),
        &payload,
        None,
    );
    let startup = match wait_for_start(post, &mut cancel_rx, deadline).await {
        Ok(Some(Ok(response))) if !response.status().is_success() => {
            runtime_error_message(response, &mut cancel_rx, deadline).await.map(Err)
        }
        Ok(Some(result)) => Some(result.map_err(|err| format!("Failed to connect to local runtime: {err}"))),
        Ok(None) => None,
        Err(_) => Some(Err(format!("No complete HTTP response headers from {backend} within {}s. Check the runtime before retrying.", START_TIMEOUT.as_secs()))),
    };
    let response_result = match startup {
        Some(result) => result,
        None => {
            cleanup_stream(&state, &request.request_id);
            crate::runtime::emit_runtime_log(
                &app,
                "llm",
                "Cancelled while waiting for the runtime response.",
                false,
            );
            let _ = app.emit(
                "llm-stream-finished",
                StreamFinishedPayload {
                    request_id: request.request_id,
                    cancelled: true,
                    error: None,
                },
            );
            return Ok(());
        }
    };

    let response = match response_result {
        Ok(resp) => {
            crate::runtime::emit_runtime_log(
                &app,
                "llm",
                &format!(
                    "HTTP {} in {:.2}s — waiting for first token (model load / prompt prefill)...",
                    resp.status().as_u16(),
                    started_at.elapsed().as_secs_f64()
                ),
                false,
            );
            resp
        }
        Err(message) => {
            cleanup_stream(&state, &request.request_id);
            crate::runtime::emit_runtime_log(&app, "llm", &message, false);
            let _ = app.emit(
                "llm-stream-finished",
                StreamFinishedPayload {
                    request_id: request.request_id,
                    cancelled: false,
                    error: Some(message.clone()),
                },
            );
            return Err(message);
        }
    };

    let mut byte_stream = response.bytes_stream();
    let mut line_buffer = String::new();
    let mut was_cancelled = false;
    let mut stream_error: Option<String> = None;
    let mut progress = StreamProgress::default();
    let mut ollama_timing: Option<OllamaTimingStats> = None;

    loop {
        tokio::select! {
            _ = tokio::time::sleep_until(deadline), if !progress.first_token_seen => {
                stream_error = Some(format!("{backend} accepted the request but produced no first token within {}s of the POST. Check the runtime before retrying.", START_TIMEOUT.as_secs()));
                break;
            }
            _ = &mut cancel_rx => {
                was_cancelled = true;
                break;
            }
            next_item = byte_stream.next() => {
                match next_item {
                    Some(Ok(bytes)) => {
                        let text = String::from_utf8_lossy(&bytes);
                        line_buffer.push_str(&text);
                        let mut stream_done = false;
                        while let Some(newline_pos) = line_buffer.find('\n') {
                            let line = line_buffer[..newline_pos].trim().to_string();
                            line_buffer.drain(..=newline_pos);
                            if line.is_empty() {
                                continue;
                            }
                            if is_ollama_native {
                                if let Ok(parsed) = serde_json::from_str::<Value>(&line) {
                                    if let Some(err_msg) = parsed.get("error").and_then(Value::as_str) {
                                        stream_error = Some(format!("Local runtime error: {}", err_msg));
                                        stream_done = true;
                                        break;
                                    }
                                    let (chunk_opt, timing_opt) =
                                        parse_ollama_native_chunk(&request.request_id, &parsed);
                                    if let Some(timing) = timing_opt {
                                        ollama_timing = Some(timing);
                                    }
                                    if let Some(chunk) = chunk_opt {
                                        progress.record_and_emit(&app, chunk, &started_at);
                                    }
                                    if parsed.get("done").and_then(Value::as_bool).unwrap_or(false) {
                                        stream_done = true;
                                        break;
                                    }
                                }
                            } else {
                                if !line.starts_with("data:") {
                                    continue;
                                }
                                let data_str = line.trim_start_matches("data:").trim();
                                if data_str == "[DONE]" {
                                    stream_done = true;
                                    break;
                                }
                                if let Ok(parsed) = serde_json::from_str::<Value>(data_str) {
                                    if let Some(chunk) = parse_sse_chunk(&request.request_id, &parsed) {
                                        progress.record_and_emit(&app, chunk, &started_at);
                                    }
                                }
                            }
                        }
                        if stream_done {
                            break;
                        }
                    }
                    Some(Err(err)) => {
                        stream_error = Some(format!("Stream interrupted: {}", err));
                        break;
                    }
                    None => {
                        let trailing = line_buffer.trim();
                        if is_ollama_native && !trailing.is_empty() {
                            if let Ok(parsed) = serde_json::from_str::<Value>(trailing) {
                                if let Some(err_msg) = parsed.get("error").and_then(Value::as_str) {
                                    stream_error = Some(format!("Local runtime error: {}", err_msg));
                                } else {
                                    let (chunk_opt, timing_opt) =
                                        parse_ollama_native_chunk(&request.request_id, &parsed);
                                    if let Some(timing) = timing_opt {
                                        ollama_timing = Some(timing);
                                    }
                                    if let Some(chunk) = chunk_opt {
                                        progress.record_and_emit(&app, chunk, &started_at);
                                    }
                                }
                            }
                        }
                        break;
                    }
                }
            }
        }
    }

    let elapsed = started_at.elapsed().as_secs_f64();
    let summary = if was_cancelled {
        format!(
            "Stream cancelled after {:.2}s ({} chunks).",
            elapsed, progress.chunk_count
        )
    } else if let Some(ref err) = stream_error {
        format!("Stream error after {:.2}s: {}", elapsed, err)
    } else if let Some(ref timing) = ollama_timing {
        let reason = progress.last_finish_reason.as_deref().unwrap_or("stop");
        let prompt_tps = if timing.prompt_eval_duration_ns > 0 {
            timing.prompt_eval_count as f64
                / (timing.prompt_eval_duration_ns as f64 / 1_000_000_000.0)
        } else {
            0.0
        };
        let gen_tps = if timing.eval_duration_ns > 0 {
            timing.eval_count as f64 / (timing.eval_duration_ns as f64 / 1_000_000_000.0)
        } else {
            0.0
        };
        format!(
            "Completed in {:.2}s (prompt: {} tok @ {:.0} tok/s, gen: {} tok @ {:.1} tok/s, reason={}).",
            elapsed,
            timing.prompt_eval_count,
            prompt_tps,
            timing.eval_count,
            gen_tps,
            reason
        )
    } else {
        let reason = progress.last_finish_reason.as_deref().unwrap_or("none");
        format!(
            "Completed in {:.2}s (reason={}, {} chunks: {} text, {} reasoning, {} tool).",
            elapsed,
            reason,
            progress.chunk_count,
            progress.content_chunks,
            progress.reasoning_chunks,
            progress.tool_chunks
        )
    };
    crate::runtime::emit_runtime_log(&app, "llm", &summary, false);

    cleanup_stream(&state, &request.request_id);
    let _ = app.emit(
        "llm-stream-finished",
        StreamFinishedPayload {
            request_id: request.request_id,
            cancelled: was_cancelled,
            error: stream_error,
        },
    );

    Ok(())
}

#[tauri::command]
pub fn cancel_chat_stream(request_id: String, state: State<'_, AppState>) -> Result<(), String> {
    let mut streams = state
        .active_streams
        .lock()
        .map_err(|_| "Active streams lock poisoned".to_string())?;
    if let Some(sender) = streams.remove(&request_id) {
        let _ = sender.send(());
    }
    Ok(())
}

#[tauri::command]
pub async fn complete_chat_once(
    request: ChatOnceRequest,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let validated_base_url = validate_local_runtime_url(&request.base_url)?;
    let is_ollama_native =
        resolve_backend(request.backend.as_deref(), &validated_base_url) == "ollama";
    let (endpoint, fallback_endpoint, payload) = if is_ollama_native {
        let primary = ollama_native_api_url(&validated_base_url, "chat");
        let fallback = localhost_ipv4_fallback(&validated_base_url)
            .map(|ipv4_base| ollama_native_api_url(&ipv4_base, "chat"));
        (
            primary,
            fallback,
            build_ollama_native_once_payload(&request),
        )
    } else {
        let primary = format!("{}/chat/completions", validated_base_url);
        let fallback = localhost_ipv4_fallback(&validated_base_url)
            .map(|ipv4_base| format!("{}/chat/completions", ipv4_base));
        (primary, fallback, build_chat_once_payload(&request))
    };

    let response = post_json_with_localhost_fallback(
        &state.http_client,
        &endpoint,
        fallback_endpoint.as_deref(),
        &payload,
        Some(std::time::Duration::from_secs(30)),
    )
    .await
    .map_err(|err| format!("Failed to connect to local runtime: {}", err))?;

    if !response.status().is_success() {
        let status = response.status();
        let body_text = response.text().await.unwrap_or_default();
        return Err(format!("Local runtime error ({}): {}", status, body_text));
    }

    let body: Value = response
        .json()
        .await
        .map_err(|err| format!("Invalid completion response from local runtime: {}", err))?;

    let content = if is_ollama_native {
        body.get("message")
            .and_then(|message| message.get("content"))
            .and_then(|value| value.as_str())
    } else {
        body.get("choices")
            .and_then(|value| value.as_array())
            .and_then(|array| array.first())
            .and_then(|choice| choice.get("message"))
            .and_then(|message| message.get("content"))
            .and_then(|value| value.as_str())
    }
    .map(str::trim)
    .filter(|text| !text.is_empty())
    .ok_or_else(|| "Local runtime returned an empty completion response.".to_string())?;

    Ok(content.to_string())
}

const MLX_PREPARE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60 * 60);

fn mlx_generated_output(body: &Value) -> bool {
    if !body["error"].is_null() {
        return false;
    }
    let Some(message) = body
        .pointer("/choices/0/message")
        .and_then(Value::as_object)
    else {
        return false;
    };
    ["content", "reasoning", "reasoning_content"]
        .iter()
        .any(|key| {
            message
                .get(*key)
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
        })
        || body
            .pointer("/usage/completion_tokens")
            .and_then(Value::as_u64)
            .is_some_and(|n| n > 0)
}

async fn probe_mlx(client: &reqwest::Client, base_url: &str, model: &str) -> Result<(), String> {
    let base = validate_local_runtime_url(base_url)?;
    if model.trim().is_empty() {
        return Err("Select an MLX model to prepare.".into());
    }
    let payload = json!({"model": model, "messages": [{"role": "user", "content": "Say OK."}], "stream": false, "max_tokens": 1});
    let response = client
        .post(format!("{base}/chat/completions"))
        .json(&payload)
        .timeout(MLX_PREPARE_TIMEOUT)
        .send()
        .await
        .map_err(|e| format!("Failed to prepare MLX model '{model}': {e}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!(
            "MLX model '{model}' preparation failed ({status}): {}",
            response.text().await.unwrap_or_default()
        ));
    }
    let body: Value = response
        .json()
        .await
        .map_err(|e| format!("Invalid completion from MLX model '{model}': {e}"))?;
    if mlx_generated_output(&body) {
        Ok(())
    } else {
        Err(format!("MLX model '{model}' returned no generated tokens."))
    }
}

#[tauri::command]
pub async fn prepare_mlx_model(
    base_url: String,
    model: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    cancellable_mlx_probe(&state, &base_url, &model).await
}

async fn cancellable_mlx_probe(
    state: &AppState,
    base_url: &str,
    model: &str,
) -> Result<(), String> {
    let mut stop = state.mlx_prepare_stop.subscribe();
    tokio::select! {
        biased;
        _ = stop.changed() => Err("MLX model preparation cancelled.".into()),
        result = probe_mlx(&state.http_client, base_url, model) => result,
    }
}

#[tauri::command]
pub async fn warm_local_model(
    base_url: String,
    backend: Option<String>,
    model: String,
    context_window: u32,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let validated_base_url = validate_local_runtime_url(&base_url)?;
    let resolved_backend = resolve_backend(backend.as_deref(), &validated_base_url);
    let trimmed_model = model.trim();
    if resolved_backend != "ollama" || trimmed_model.is_empty() {
        return Ok("skipped".to_string());
    }

    let endpoint = ollama_native_api_url(&validated_base_url, "chat");
    let fallback_endpoint = localhost_ipv4_fallback(&validated_base_url)
        .map(|ipv4_base| ollama_native_api_url(&ipv4_base, "chat"));
    let payload = json!({
        "model": trimmed_model,
        "messages": [],
        "stream": false,
        "keep_alive": "30m",
        "options": {
            "num_ctx": context_window,
        }
    });

    let started_at = std::time::Instant::now();
    crate::runtime::emit_runtime_log(
        &app,
        "llm",
        &format!("Preloading '{}' into memory...", trimmed_model),
        false,
    );

    let response = post_json_with_localhost_fallback(
        &state.http_client,
        &endpoint,
        fallback_endpoint.as_deref(),
        &payload,
        Some(std::time::Duration::from_secs(90)),
    )
    .await
    .map_err(|err| {
        let message = format!("Failed to preload local model '{}': {}", trimmed_model, err);
        crate::runtime::emit_runtime_log(&app, "llm", &message, false);
        message
    })?;

    if !response.status().is_success() {
        let status = response.status();
        let body_text = response.text().await.unwrap_or_default();
        let message = format!(
            "Failed to preload local model '{}' ({}): {}",
            trimmed_model, status, body_text
        );
        crate::runtime::emit_runtime_log(&app, "llm", &message, false);
        return Err(message);
    }

    let elapsed = started_at.elapsed().as_secs_f64();
    let message = format!(
        "Model '{}' warm in memory ({:.1}s).",
        trimmed_model, elapsed
    );
    crate::runtime::emit_runtime_log(&app, "llm", &message, false);
    Ok(message)
}

fn parse_ollama_native_chunk(
    request_id: &str,
    parsed: &Value,
) -> (Option<StreamChunkPayload>, Option<OllamaTimingStats>) {
    let message = parsed.get("message");
    let content_delta = message
        .and_then(|m| m.get("content"))
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(String::from);
    let reasoning_delta = message
        .and_then(|m| m.get("thinking"))
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(String::from);
    let tool_call_deltas = message
        .and_then(|m| m.get("tool_calls"))
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
        .map(|arr| {
            arr.iter()
                .enumerate()
                .map(|(idx, tc)| {
                    let id = tc
                        .get("id")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .unwrap_or_else(|| {
                            format!("ollama_call_{}_{}", idx, uuid::Uuid::new_v4().simple())
                        });
                    let func = tc.get("function");
                    let name = func
                        .and_then(|f| f.get("name"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let arguments = match func.and_then(|f| f.get("arguments")) {
                        Some(Value::String(s)) => s.clone(),
                        Some(other) => {
                            serde_json::to_string(other).unwrap_or_else(|_| "{}".to_string())
                        }
                        None => "{}".to_string(),
                    };
                    json!({
                        "index": idx,
                        "id": id,
                        "function": {
                            "name": name,
                            "arguments": arguments,
                        }
                    })
                })
                .collect::<Vec<Value>>()
        });

    let done = parsed.get("done").and_then(Value::as_bool).unwrap_or(false);
    let finish_reason = if done {
        Some(
            parsed
                .get("done_reason")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("stop")
                .to_string(),
        )
    } else {
        None
    };

    let timing = if done {
        Some(OllamaTimingStats {
            prompt_eval_count: parsed
                .get("prompt_eval_count")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            prompt_eval_duration_ns: parsed
                .get("prompt_eval_duration")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            eval_count: parsed
                .get("eval_count")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            eval_duration_ns: parsed
                .get("eval_duration")
                .and_then(Value::as_u64)
                .unwrap_or(0),
        })
    } else {
        None
    };

    let chunk = if content_delta.is_some()
        || reasoning_delta.is_some()
        || tool_call_deltas.is_some()
        || finish_reason.is_some()
    {
        Some(StreamChunkPayload {
            request_id: request_id.to_string(),
            content_delta,
            reasoning_delta,
            tool_call_deltas,
            finish_reason,
        })
    } else {
        None
    };

    (chunk, timing)
}

fn parse_sse_chunk(request_id: &str, parsed: &Value) -> Option<StreamChunkPayload> {
    let choice = parsed
        .get("choices")
        .and_then(|value| value.as_array())
        .and_then(|array| array.first())?;

    let delta = choice.get("delta");
    let content_delta = delta
        .and_then(|value| value.get("content"))
        .and_then(|value| value.as_str())
        .filter(|text| !text.is_empty())
        .map(|text| text.to_string());
    let reasoning_delta = delta
        .and_then(|value| {
            value
                .get("reasoning_content")
                .and_then(|v| v.as_str())
                .filter(|text| !text.is_empty())
                .or_else(|| {
                    value
                        .get("reasoning")
                        .and_then(|v| v.as_str())
                        .filter(|text| !text.is_empty())
                })
        })
        .map(|text| text.to_string());
    let tool_call_deltas = delta
        .and_then(|value| value.get("tool_calls"))
        .and_then(|value| value.as_array())
        .filter(|array| !array.is_empty())
        .cloned();
    let finish_reason = choice
        .get("finish_reason")
        .and_then(|value| value.as_str())
        .filter(|reason| !reason.is_empty())
        .map(|reason| reason.to_string());

    if content_delta.is_some()
        || reasoning_delta.is_some()
        || tool_call_deltas.is_some()
        || finish_reason.is_some()
    {
        Some(StreamChunkPayload {
            request_id: request_id.to_string(),
            content_delta,
            reasoning_delta,
            tool_call_deltas,
            finish_reason,
        })
    } else {
        None
    }
}

fn cleanup_stream(state: &State<'_, AppState>, request_id: &str) {
    if let Ok(mut streams) = state.active_streams.lock() {
        streams.remove(request_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mlx_accepts_reasoning_or_token_accounting_but_not_empty_choices() {
        for body in [
            json!({"choices":[{"message":{"reasoning_content":"h"}}]}),
            json!({"choices":[{"message":{"reasoning":"h"}}]}),
            json!({"choices":[{"message":{"role":"assistant","content":""}}], "usage":{"completion_tokens":1}}),
        ] {
            assert!(mlx_generated_output(&body), "{body}");
        }
        for body in [
            json!({"choices":[]}),
            json!({"usage":{"completion_tokens":1}}),
            json!({"choices":[{"message":{"content":""}}],"usage":{"prompt_tokens":1}}),
            json!({"error":"load failed","choices":[{"message":{"content":"OK"}}]}),
        ] {
            assert!(!mlx_generated_output(&body), "{body}");
        }
    }

    #[tokio::test]
    async fn mlx_probe_cancels_when_runtime_is_stopped() {
        let state = AppState::default();
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1", server.local_addr().unwrap());
        let stop = async {
            let (_socket, _) = server.accept().await.unwrap();
            state.mlx_prepare_stop.send_replace(());
        };
        let (result, _) = tokio::join!(cancellable_mlx_probe(&state, &url, "test/model"), stop);
        assert!(result.unwrap_err().contains("cancelled"));
    }

    #[tokio::test]
    async fn mlx_probe_does_not_follow_external_redirects() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1", server.local_addr().unwrap());
        let redirect = async {
            let (mut socket, _) = server.accept().await.unwrap();
            socket.read(&mut [0; 4096]).await.unwrap();
            socket.write_all(b"HTTP/1.1 307 Temporary Redirect\r\nLocation: http://unreachable.invalid/\r\nContent-Length: 0\r\n\r\n").await.unwrap();
        };
        let state = AppState::default();
        let (result, _) = tokio::join!(probe_mlx(&state.http_client, &url, "test/model"), redirect);
        assert!(result.unwrap_err().contains("307"));
    }

    #[tokio::test]
    async fn mlx_does_not_resubmit_after_connection_drops() {
        use tokio::io::AsyncReadExt;
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!(
            "http://localhost:{}/v1",
            server.local_addr().unwrap().port()
        );
        let drop_after_request = async {
            let (mut socket, _) = server.accept().await.unwrap();
            assert!(socket.read(&mut [0; 4096]).await.unwrap() > 0);
            drop(socket);
            // Keep accepting so an erroneous fallback fails promptly instead of hanging.
            let second =
                tokio::time::timeout(std::time::Duration::from_millis(200), server.accept()).await;
            assert!(second.is_err(), "POST was submitted twice");
        };
        let state = AppState::default();
        let (result, _) = tokio::join!(
            probe_mlx(&state.http_client, &url, "test/model"),
            drop_after_request
        );
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn mlx_preparation_probes_selected_model() {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1/", server.local_addr().unwrap());
        let response = tokio::spawn(async move {
            let (connection, _) = server.accept().await.unwrap();
            let mut socket = BufReader::new(connection);
            let mut line = String::new();
            socket.read_line(&mut line).await.unwrap();
            assert!(line.starts_with("POST /v1/chat/completions "));
            let mut size = None;
            loop {
                line.clear();
                socket.read_line(&mut line).await.unwrap();
                if line == "\r\n" {
                    break;
                }
                if let Some(n) = line.to_lowercase().strip_prefix("content-length:") {
                    size = Some(n.trim().parse::<usize>().unwrap());
                }
            }
            let mut bytes = vec![0; size.unwrap()];
            socket.read_exact(&mut bytes).await.unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(body["model"], "test/selected");
            assert_eq!(body["max_tokens"], 1);
            assert_eq!(body["stream"], false);
            assert_eq!(body["messages"][0]["role"], "user");
            socket.get_mut().write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"choices\":[{\"message\":{\"content\":\"OK\"}}]}").await.unwrap();
        });
        probe_mlx(&AppState::default().http_client, &url, "test/selected")
            .await
            .unwrap();
        response.await.unwrap();
    }

    #[tokio::test]
    async fn stalled_start_is_bounded_and_cancellable() {
        let (tx, mut rx) = oneshot::channel();
        let stalled = std::future::pending::<()>;
        assert!(
            wait_for_start(stalled(), &mut rx, tokio::time::Instant::now())
                .await
                .is_err()
        );
        tx.send(()).unwrap();
        let later = tokio::time::Instant::now() + std::time::Duration::from_secs(60);
        assert!(wait_for_start(stalled(), &mut rx, later)
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn stalled_error_body_preserves_http_status() {
        let body = reqwest::Body::wrap_stream(futures_util::stream::pending::<
            Result<Vec<u8>, std::io::Error>,
        >());
        let response = tauri::http::Response::builder()
            .status(503)
            .body(body)
            .unwrap()
            .into();
        let (_tx, mut rx) = oneshot::channel();
        let message = runtime_error_message(response, &mut rx, tokio::time::Instant::now())
            .await
            .expect("not cancelled");
        assert!(message.contains("503 Service Unavailable"), "{message}");
    }

    fn sample_request(
        base_url: &str,
        backend: Option<&str>,
        disable_thinking: bool,
    ) -> ChatStreamRequest {
        ChatStreamRequest {
            request_id: "req-1".to_string(),
            base_url: base_url.to_string(),
            backend: backend.map(String::from),
            model: "qwen3-coder".to_string(),
            temperature: 0.2,
            context_window: 32768,
            max_tokens: 4096,
            disable_thinking,
            messages: vec![json!({"role": "user", "content": "hi"})],
            tools: vec![json!({"type": "function", "function": {"name": "read_file"}})],
        }
    }

    #[test]
    fn builds_ollama_payload_explicit_and_inferred() {
        let explicit = sample_request("http://127.0.0.1:9000/v1", Some("ollama"), true);
        let payload = build_chat_completion_payload(&explicit);
        assert_eq!(payload["options"]["num_ctx"], json!(32768));
        assert_eq!(payload["keep_alive"], json!("30m"));
        assert_eq!(payload["think"], json!(false));
        assert_eq!(payload["tool_choice"], json!("auto"));
        assert!(payload.get("cache_prompt").is_none());
        assert!(payload.get("chat_template_kwargs").is_none());

        let inferred = sample_request("http://localhost:11434/v1", None, false);
        let inferred_payload = build_chat_completion_payload(&inferred);
        assert_eq!(inferred_payload["options"]["num_ctx"], json!(32768));
        assert_eq!(inferred_payload["keep_alive"], json!("30m"));
        assert!(inferred_payload.get("think").is_none());
    }

    #[test]
    fn builds_mlx_payload() {
        let mut req = sample_request("http://localhost:8080/v1", Some("mlx"), true);
        let payload = build_chat_completion_payload(&req);
        assert_eq!(
            payload["chat_template_kwargs"]["enable_thinking"],
            json!(false)
        );
        assert!(payload.get("options").is_none());
        assert!(payload.get("think").is_none());
        assert!(payload.get("cache_prompt").is_none());

        req.disable_thinking = false;
        let payload_no_disable = build_chat_completion_payload(&req);
        assert!(payload_no_disable.get("chat_template_kwargs").is_none());
    }

    #[test]
    fn builds_llama_cpp_payload() {
        let req = sample_request("http://localhost:8080/v1", Some("llama_cpp"), true);
        let payload = build_chat_completion_payload(&req);
        assert_eq!(payload["cache_prompt"], json!(true));
        assert_eq!(
            payload["chat_template_kwargs"]["enable_thinking"],
            json!(false)
        );
        assert!(payload.get("options").is_none());
    }

    #[test]
    fn builds_openai_compatible_payload_explicit_and_inferred() {
        let mut req = sample_request("http://localhost:1234/v1", None, true);
        req.tools.clear();
        let payload = build_chat_completion_payload(&req);
        assert_eq!(payload["model"], json!("qwen3-coder"));
        assert_eq!(payload["stream"], json!(true));
        assert!(payload.get("tools").is_none());
        assert!(payload.get("tool_choice").is_none());
        assert!(payload.get("options").is_none());
        assert!(payload.get("keep_alive").is_none());
        assert!(payload.get("think").is_none());
        assert!(payload.get("cache_prompt").is_none());
        assert!(payload.get("chat_template_kwargs").is_none());

        let explicit = sample_request("http://localhost:11434/v1", Some("openai_compatible"), true);
        let explicit_payload = build_chat_completion_payload(&explicit);
        assert!(explicit_payload.get("options").is_none());
        assert!(explicit_payload.get("think").is_none());
    }

    #[test]
    fn builds_chat_once_payload_with_stream_false_and_backend_flags() {
        let ollama_req = ChatOnceRequest {
            base_url: "http://127.0.0.1:11434/v1".to_string(),
            backend: None,
            model: "qwen3-coder".to_string(),
            temperature: 0.1,
            context_window: 16384,
            max_tokens: 1024,
            disable_thinking: true,
            messages: vec![json!({"role": "user", "content": "summarize"})],
        };
        let ollama_payload = build_chat_once_payload(&ollama_req);
        assert_eq!(ollama_payload["stream"], json!(false));
        assert!(ollama_payload.get("tools").is_none());
        assert!(ollama_payload.get("tool_choice").is_none());
        assert_eq!(ollama_payload["options"]["num_ctx"], json!(16384));
        assert_eq!(ollama_payload["keep_alive"], json!("30m"));
        assert_eq!(ollama_payload["think"], json!(false));

        let llama_req = ChatOnceRequest {
            base_url: "http://127.0.0.1:8080/v1".to_string(),
            backend: Some("llama_cpp".to_string()),
            model: "qwen3-coder".to_string(),
            temperature: 0.1,
            context_window: 16384,
            max_tokens: 1024,
            disable_thinking: true,
            messages: vec![json!({"role": "user", "content": "summarize"})],
        };
        let llama_payload = build_chat_once_payload(&llama_req);
        assert_eq!(llama_payload["stream"], json!(false));
        assert_eq!(llama_payload["cache_prompt"], json!(true));
        assert_eq!(
            llama_payload["chat_template_kwargs"]["enable_thinking"],
            json!(false)
        );
    }

    #[test]
    fn parses_sse_chunk_content_reasoning_tool_calls_and_finish_reason() {
        let content_chunk = parse_sse_chunk(
            "req-1",
            &json!({
                "choices": [{
                    "delta": { "content": "Hello" },
                    "finish_reason": null
                }]
            }),
        )
        .expect("expected content chunk");
        assert_eq!(content_chunk.request_id, "req-1");
        assert_eq!(content_chunk.content_delta.as_deref(), Some("Hello"));
        assert_eq!(content_chunk.reasoning_delta, None);
        assert_eq!(content_chunk.tool_call_deltas, None);
        assert_eq!(content_chunk.finish_reason, None);

        let reasoning_content_chunk = parse_sse_chunk(
            "req-2",
            &json!({
                "choices": [{
                    "delta": { "reasoning_content": "Let me think" }
                }]
            }),
        )
        .expect("expected reasoning_content chunk");
        assert_eq!(
            reasoning_content_chunk.reasoning_delta.as_deref(),
            Some("Let me think")
        );
        assert_eq!(reasoning_content_chunk.content_delta, None);

        let reasoning_fallback_chunk = parse_sse_chunk(
            "req-3",
            &json!({
                "choices": [{
                    "delta": { "reasoning": "Fallback thought" }
                }]
            }),
        )
        .expect("expected reasoning fallback chunk");
        assert_eq!(
            reasoning_fallback_chunk.reasoning_delta.as_deref(),
            Some("Fallback thought")
        );

        let tool_and_finish_chunk = parse_sse_chunk(
            "req-4",
            &json!({
                "choices": [{
                    "delta": {
                        "tool_calls": [{
                            "index": 0,
                            "id": "call_1",
                            "function": { "name": "read_file", "arguments": "{}" }
                        }]
                    },
                    "finish_reason": "tool_calls"
                }]
            }),
        )
        .expect("expected tool and finish_reason chunk");
        assert_eq!(
            tool_and_finish_chunk.tool_call_deltas,
            Some(vec![json!({
                "index": 0,
                "id": "call_1",
                "function": { "name": "read_file", "arguments": "{}" }
            })])
        );
        assert_eq!(
            tool_and_finish_chunk.finish_reason.as_deref(),
            Some("tool_calls")
        );

        assert!(parse_sse_chunk(
            "req-5",
            &json!({
                "choices": [{
                    "delta": { "role": "assistant", "content": "" },
                    "finish_reason": null
                }]
            }),
        )
        .is_none());
        assert!(parse_sse_chunk("req-6", &json!({ "choices": [] })).is_none());
    }

    #[test]
    fn resolves_ollama_native_api_url_from_v1_or_root() {
        assert_eq!(
            ollama_native_api_url("http://localhost:11434/v1", "chat"),
            "http://localhost:11434/api/chat"
        );
        assert_eq!(
            ollama_native_api_url("http://localhost:11434/v1/", "chat"),
            "http://localhost:11434/api/chat"
        );
        assert_eq!(
            ollama_native_api_url("http://127.0.0.1:11434", "chat"),
            "http://127.0.0.1:11434/api/chat"
        );
        assert_eq!(
            ollama_native_api_url("http://127.0.0.1:11434/", "/tags"),
            "http://127.0.0.1:11434/api/tags"
        );
    }

    #[test]
    fn builds_ollama_native_chat_and_once_payloads() {
        let mut req = sample_request("http://localhost:11434/v1", Some("ollama"), true);
        req.messages = vec![
            json!({"role": "user", "content": "read foo.rs"}),
            json!({
                "role": "assistant",
                "content": null,
                "tool_calls": [
                    {
                        "id": "call_1",
                        "type": "function",
                        "function": {
                            "name": "read_file",
                            "arguments": "{\"path\":\"foo.rs\"}"
                        }
                    },
                    {
                        "id": "call_2",
                        "type": "function",
                        "function": {
                            "name": "list_dir",
                            "arguments": "not-json"
                        }
                    }
                ]
            }),
            json!({"role": "tool", "tool_call_id": "call_1"}),
        ];

        let payload = build_ollama_native_chat_payload(&req);
        assert_eq!(payload["model"], json!("qwen3-coder"));
        assert_eq!(payload["stream"], json!(true));
        assert_eq!(payload["think"], json!(false));
        assert_eq!(payload["keep_alive"], json!("30m"));
        assert_eq!(payload["options"]["num_ctx"], json!(32768));
        assert!((payload["options"]["temperature"].as_f64().unwrap() - 0.2).abs() < 1e-6);
        assert_eq!(payload["options"]["num_predict"], json!(4096));
        assert_eq!(payload["tools"].as_array().unwrap().len(), 1);
        assert!(payload.get("tool_choice").is_none());

        assert_eq!(payload["messages"][1]["content"], json!(""));
        assert_eq!(
            payload["messages"][1]["tool_calls"][0]["function"]["arguments"],
            json!({"path": "foo.rs"})
        );
        assert_eq!(
            payload["messages"][1]["tool_calls"][1]["function"]["arguments"],
            json!({})
        );
        assert_eq!(payload["messages"][2]["content"], json!(""));

        req.disable_thinking = false;
        req.tools.clear();
        let thinking_payload = build_ollama_native_chat_payload(&req);
        assert_eq!(thinking_payload["think"], json!(true));
        assert!(thinking_payload.get("tools").is_none());

        let once_req = ChatOnceRequest {
            base_url: "http://localhost:11434/v1".to_string(),
            backend: Some("ollama".to_string()),
            model: "qwen3-coder".to_string(),
            temperature: 0.1,
            context_window: 16384,
            max_tokens: 512,
            disable_thinking: true,
            messages: vec![json!({"role": "user", "content": null})],
        };
        let once_payload = build_ollama_native_once_payload(&once_req);
        assert_eq!(once_payload["stream"], json!(false));
        assert_eq!(once_payload["think"], json!(false));
        assert_eq!(once_payload["keep_alive"], json!("30m"));
        assert_eq!(once_payload["options"]["num_ctx"], json!(16384));
        assert_eq!(once_payload["options"]["num_predict"], json!(512));
        assert_eq!(once_payload["messages"][0]["content"], json!(""));
        assert!(once_payload.get("tools").is_none());
    }

    #[test]
    fn parses_ollama_native_chunks_and_timing_stats() {
        let (content_chunk, timing_none) = parse_ollama_native_chunk(
            "req-1",
            &json!({
                "message": { "role": "assistant", "content": "Hello ", "thinking": "Step 1" },
                "done": false
            }),
        );
        let chunk = content_chunk.expect("expected content and thinking chunk");
        assert_eq!(chunk.request_id, "req-1");
        assert_eq!(chunk.content_delta.as_deref(), Some("Hello "));
        assert_eq!(chunk.reasoning_delta.as_deref(), Some("Step 1"));
        assert_eq!(chunk.tool_call_deltas, None);
        assert_eq!(chunk.finish_reason, None);
        assert_eq!(timing_none, None);

        let (tool_chunk_opt, tool_timing) = parse_ollama_native_chunk(
            "req-2",
            &json!({
                "message": {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [
                        {
                            "function": {
                                "name": "read_file",
                                "arguments": { "path": "src/main.rs" }
                            }
                        },
                        {
                            "id": "call_explicit",
                            "function": {
                                "name": "write_file",
                                "arguments": { "path": "out.txt" }
                            }
                        }
                    ]
                },
                "done": false
            }),
        );
        assert_eq!(tool_timing, None);
        let tool_chunk = tool_chunk_opt.expect("expected tool call chunk");
        assert_eq!(tool_chunk.content_delta, None);
        let deltas = tool_chunk.tool_call_deltas.expect("expected tool deltas");
        assert_eq!(deltas.len(), 2);
        assert_eq!(deltas[0]["index"], json!(0));
        assert!(deltas[0]["id"]
            .as_str()
            .unwrap()
            .starts_with("ollama_call_0_"));
        assert_eq!(deltas[0]["function"]["name"], json!("read_file"));
        assert_eq!(
            serde_json::from_str::<Value>(deltas[0]["function"]["arguments"].as_str().unwrap())
                .unwrap(),
            json!({ "path": "src/main.rs" })
        );
        assert_eq!(deltas[1]["index"], json!(1));
        assert_eq!(deltas[1]["id"], json!("call_explicit"));

        let (done_chunk_opt, done_timing) = parse_ollama_native_chunk(
            "req-3",
            &json!({
                "message": { "role": "assistant", "content": "" },
                "done": true,
                "done_reason": "stop",
                "prompt_eval_count": 1420,
                "prompt_eval_duration": 2320261438_u64,
                "eval_count": 184,
                "eval_duration": 2346938775_u64
            }),
        );
        let done_chunk = done_chunk_opt.expect("expected done chunk");
        assert_eq!(done_chunk.finish_reason.as_deref(), Some("stop"));
        assert_eq!(
            done_timing,
            Some(OllamaTimingStats {
                prompt_eval_count: 1420,
                prompt_eval_duration_ns: 2320261438,
                eval_count: 184,
                eval_duration_ns: 2346938775,
            })
        );
    }
}
