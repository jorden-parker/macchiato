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

pub struct AppState {
    pub workspace_root: Mutex<Option<PathBuf>>,
    pub edit_snapshots: Mutex<Vec<FileSnapshot>>,
    pub active_streams: Mutex<HashMap<String, oneshot::Sender<()>>>,
    pub running_servers: Mutex<HashMap<String, ManagedServerProcess>>,
    pub server_logs: Mutex<HashMap<String, VecDeque<String>>>,
    pub http_client: reqwest::Client,
}

impl Default for AppState {
    fn default() -> Self {
        let http_client = reqwest::Client::builder()
            .pool_max_idle_per_host(8)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        Self {
            workspace_root: Mutex::new(None),
            edit_snapshots: Mutex::new(Vec::new()),
            active_streams: Mutex::new(HashMap::new()),
            running_servers: Mutex::new(HashMap::new()),
            server_logs: Mutex::new(HashMap::new()),
            http_client,
        }
    }
}
