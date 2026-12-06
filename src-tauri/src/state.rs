use serde::{Deserialize, Serialize};
use std::collections::HashMap;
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
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            workspace_root: Mutex::new(None),
            edit_snapshots: Mutex::new(Vec::new()),
            active_streams: Mutex::new(HashMap::new()),
            running_servers: Mutex::new(HashMap::new()),
        }
    }
}
