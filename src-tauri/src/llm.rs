use futures_util::StreamExt;
use reqwest::Client;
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
    pub model: String,
    pub temperature: f32,
    pub context_window: u32,
    pub max_tokens: u32,
    pub disable_thinking: bool,
    pub messages: Vec<Value>,
    pub tools: Vec<Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StreamChunkPayload {
    request_id: String,
    content_delta: Option<String>,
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

#[tauri::command]
pub async fn check_local_runtime(base_url: String) -> RuntimeHealthReport {
    let normalized = match validate_local_runtime_url(&base_url) {
        Ok(valid) => valid,
        Err(reason) => {
            return RuntimeHealthReport {
                connected: false,
                base_url,
                models: Vec::new(),
                error: Some(reason),
            };
        }
    };
    let client = Client::new();
    let models_url = format!("{}/models", normalized);

    match client.get(&models_url).send().await {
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

    let endpoint = format!("{}/chat/completions", validated_base_url);
    let mut payload = json!({
        "model": request.model,
        "messages": request.messages,
        "temperature": request.temperature,
        "max_tokens": request.max_tokens,
        "stream": true,
        "options": {
            "num_ctx": request.context_window
        }
    });

    if !request.tools.is_empty() {
        payload["tools"] = Value::Array(request.tools.clone());
        payload["tool_choice"] = Value::String("auto".to_string());
    }
    if request.disable_thinking {
        payload["think"] = Value::Bool(false);
    }

    let client = Client::new();
    let response_result = client.post(&endpoint).json(&payload).send().await;

    let response = match response_result {
        Ok(resp) if resp.status().is_success() => resp,
        Ok(resp) => {
            let status = resp.status();
            let body_text = resp.text().await.unwrap_or_default();
            cleanup_stream(&state, &request.request_id);
            let message = format!("Local runtime error ({}): {}", status, body_text);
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
                                emit_parsed_sse_chunk(&app, &request.request_id, &parsed);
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

fn emit_parsed_sse_chunk(app: &AppHandle, request_id: &str, parsed: &Value) {
    let Some(choice) = parsed
        .get("choices")
        .and_then(|value| value.as_array())
        .and_then(|array| array.first())
    else {
        return;
    };

    let delta = choice.get("delta");
    let content_delta = delta
        .and_then(|value| value.get("content"))
        .and_then(|value| value.as_str())
        .map(|text| text.to_string());
    let tool_call_deltas = delta
        .and_then(|value| value.get("tool_calls"))
        .and_then(|value| value.as_array())
        .cloned();
    let finish_reason = choice
        .get("finish_reason")
        .and_then(|value| value.as_str())
        .map(|reason| reason.to_string());

    if content_delta.is_some() || tool_call_deltas.is_some() || finish_reason.is_some() {
        let _ = app.emit(
            "llm-stream-chunk",
            StreamChunkPayload {
                request_id: request_id.to_string(),
                content_delta,
                tool_call_deltas,
                finish_reason,
            },
        );
    }
}

fn cleanup_stream(state: &State<'_, AppState>, request_id: &str) {
    if let Ok(mut streams) = state.active_streams.lock() {
        streams.remove(request_id);
    }
}
