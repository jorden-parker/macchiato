use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::Mutex;
use tokio::sync::oneshot;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSnapshot {
    pub id: String,
    pub relative_path: String,
    pub previous_content: Option<String>,
    pub description: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningServerInfo {
    pub id: String,
    pub command: String,
    pub detected_url: Option<String>,
}

pub struct ManagedServerProcess {
    pub info: RunningServerInfo,
    pub shutdown_sender: Option<oneshot::Sender<()>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ManagedRuntimeStatus {
    pub running: bool,
    pub backend: Option<String>,
    pub model: Option<String>,
    pub base_url: Option<String>,
    pub command_preview: Option<String>,
    pub pulling_model: Option<String>,
    pub last_error: Option<String>,
}

pub struct ManagedRuntimeProcess {
    pub status: ManagedRuntimeStatus,
    pub shutdown_sender: Option<oneshot::Sender<()>>,
}

pub struct AppState {
    pub workspace_root: Mutex<Option<PathBuf>>,
    pub edit_snapshots: Mutex<Vec<FileSnapshot>>,
    pub active_streams: Mutex<HashMap<String, oneshot::Sender<()>>>,
    pub running_servers: Mutex<HashMap<String, ManagedServerProcess>>,
    pub server_logs: Mutex<HashMap<String, VecDeque<String>>>,
    pub managed_runtime: Mutex<Option<ManagedRuntimeProcess>>,
    pub runtime_logs: Mutex<VecDeque<String>>,
    pub http_client: reqwest::Client,
}

impl Default for AppState {
    fn default() -> Self {
        let http_client = reqwest::Client::builder()
            .no_proxy()
            .pool_max_idle_per_host(8)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        Self {
            workspace_root: Mutex::new(None),
            edit_snapshots: Mutex::new(Vec::new()),
            active_streams: Mutex::new(HashMap::new()),
            running_servers: Mutex::new(HashMap::new()),
            server_logs: Mutex::new(HashMap::new()),
            managed_runtime: Mutex::new(None),
            runtime_logs: Mutex::new(VecDeque::new()),
            http_client,
        }
    }
}
