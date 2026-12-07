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

    let endpoint = format!("{}/chat/completions", validated_base_url);
    let payload = build_chat_completion_payload(&request);
    let backend = resolve_backend(request.backend.as_deref(), &request.base_url);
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

    let first_attempt = state
        .http_client
        .post(&endpoint)
        .json(&payload)
        .send()
        .await;

    let response_result = match first_attempt {
        Ok(resp) => Ok(resp),
        Err(first_err) => {
            if let Some(ipv4_base) = localhost_ipv4_fallback(&validated_base_url) {
                let fallback_endpoint = format!("{}/chat/completions", ipv4_base);
                state
                    .http_client
                    .post(&fallback_endpoint)
                    .json(&payload)
                    .send()
                    .await
                    .or(Err(first_err))
            } else {
                Err(first_err)
            }
        }
    };

    let response = match response_result {
        Ok(resp) if resp.status().is_success() => {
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
        Ok(resp) => {
            let status = resp.status();
            let body_text = resp.text().await.unwrap_or_default();
            cleanup_stream(&state, &request.request_id);
            let message = format!("Local runtime error ({}): {}", status, body_text);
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
        Err(err) => {
            cleanup_stream(&state, &request.request_id);
            let message = format!("Failed to connect to local runtime: {}", err);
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
    let mut first_token_seen = false;
    let mut chunk_count: usize = 0;
    let mut content_chunks: usize = 0;
    let mut reasoning_chunks: usize = 0;
    let mut tool_chunks: usize = 0;
    let mut last_finish_reason: Option<String> = None;

    loop {
        tokio::select! {
            _ = &mut cancel_rx => {
                was_cancelled = true;
                break;
            }
            next_item = byte_stream.next() => {
                match next_item {
                    Some(Ok(bytes)) => {
                        let text = String::from_utf8_lossy(&bytes);
                        line_buffer.push_str(&text);
                        while let Some(newline_pos) = line_buffer.find('\n') {
                            let line = line_buffer[..newline_pos].trim().to_string();
                            line_buffer.drain(..=newline_pos);
                            if line.is_empty() || !line.starts_with("data:") {
                                continue;
                            }
                            let data_str = line.trim_start_matches("data:").trim();
                            if data_str == "[DONE]" {
                                break;
                            }
                            if let Ok(parsed) = serde_json::from_str::<Value>(data_str) {
                                if let Some(chunk) = emit_parsed_sse_chunk(&app, &request.request_id, &parsed) {
                                    chunk_count += 1;
                                    let has_content = chunk.content_delta.as_deref().is_some_and(|s| !s.is_empty());
                                    let has_reasoning = chunk.reasoning_delta.as_deref().is_some_and(|s| !s.is_empty());
                                    let has_tool = chunk.tool_call_deltas.as_ref().is_some_and(|t| !t.is_empty());
                                    if has_content {
                                        content_chunks += 1;
                                    }
                                    if has_reasoning {
                                        reasoning_chunks += 1;
                                    }
                                    if has_tool {
                                        tool_chunks += 1;
                                    }
                                    if let Some(reason) = chunk.finish_reason.as_ref() {
                                        last_finish_reason = Some(reason.clone());
                                    }
                                    if !first_token_seen && (has_content || has_reasoning || has_tool) {
                                        first_token_seen = true;
                                        let kind = if has_tool {
                                            "tool call"
                                        } else if has_reasoning {
                                            "reasoning"
                                        } else {
                                            "response"
                                        };
                                        crate::runtime::emit_runtime_log(
                                            &app,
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
                        }
                    }
                    Some(Err(err)) => {
                        stream_error = Some(format!("Stream interrupted: {}", err));
                        break;
                    }
                    None => break,
                }
            }
        }
    }

    let elapsed = started_at.elapsed().as_secs_f64();
    let summary = if was_cancelled {
        format!(
            "Stream cancelled after {:.2}s ({} chunks).",
            elapsed, chunk_count
        )
    } else if let Some(ref err) = stream_error {
        format!("Stream error after {:.2}s: {}", elapsed, err)
    } else {
        let reason = last_finish_reason.as_deref().unwrap_or("none");
        format!(
            "Completed in {:.2}s (reason={}, {} chunks: {} text, {} reasoning, {} tool).",
            elapsed, reason, chunk_count, content_chunks, reasoning_chunks, tool_chunks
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
    let endpoint = format!("{}/chat/completions", validated_base_url);
    let payload = build_chat_once_payload(&request);

    let first_attempt = state
        .http_client
        .post(&endpoint)
        .timeout(std::time::Duration::from_secs(30))
        .json(&payload)
        .send()
        .await;

    let response = match first_attempt {
        Ok(resp) => resp,
        Err(first_err) => {
            if let Some(ipv4_base) = localhost_ipv4_fallback(&validated_base_url) {
                let fallback_endpoint = format!("{}/chat/completions", ipv4_base);
                state
                    .http_client
                    .post(&fallback_endpoint)
                    .timeout(std::time::Duration::from_secs(30))
                    .json(&payload)
                    .send()
                    .await
                    .map_err(|_| format!("Failed to connect to local runtime: {}", first_err))?
            } else {
                return Err(format!("Failed to connect to local runtime: {}", first_err));
            }
        }
    };

    if !response.status().is_success() {
        let status = response.status();
        let body_text = response.text().await.unwrap_or_default();
        return Err(format!("Local runtime error ({}): {}", status, body_text));
    }

    let body: Value = response
        .json()
        .await
        .map_err(|err| format!("Invalid completion response from local runtime: {}", err))?;

    let content = body
        .get("choices")
        .and_then(|value| value.as_array())
        .and_then(|array| array.first())
        .and_then(|choice| choice.get("message"))
        .and_then(|message| message.get("content"))
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .ok_or_else(|| "Local runtime returned an empty completion response.".to_string())?;

    Ok(content.to_string())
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

fn emit_parsed_sse_chunk(
    app: &AppHandle,
    request_id: &str,
    parsed: &Value,
) -> Option<StreamChunkPayload> {
    let chunk = parse_sse_chunk(request_id, parsed)?;
    let _ = app.emit("llm-stream-chunk", chunk.clone());
    Some(chunk)
}

fn cleanup_stream(state: &State<'_, AppState>, request_id: &str) {
    if let Ok(mut streams) = state.active_streams.lock() {
        streams.remove(request_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
