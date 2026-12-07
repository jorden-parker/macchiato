import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import type {
  CommandExecutionResult,
  CommandSafetyAssessment,
  EditApplyResult,
  EditDiffPreview,
  FileEditOperation,
  FileSnapshot,
  FileTreeEntry,
  InstalledRuntimesReport,
  ManagedRuntimeStatus,
  MemoryCategory,
  MemoryEntry,
  MemoryScope,
  MemorySnapshot,
  ProjectStackReport,
  RunningServerInfo,
  RuntimeBackend,
  RuntimeHealthReport,
  RuntimeLaunchRequest,
  RuntimeStatusSnapshot,
  StoredSession,
  WorkspaceSessionsSnapshot,
} from "../types/studio";

export interface StreamChunkEvent {
  requestId: string;
  contentDelta: string | null;
  reasoningDelta?: string | null;
  toolCallDeltas: Array<{
    index?: number;
    id?: string;
    function?: {
      name?: string;
      arguments?: string;
    };
  }> | null;
  finishReason: string | null;
}

export interface StreamFinishedEvent {
  requestId: string;
  cancelled: boolean;
  error: string | null;
}

export interface DevServerLogEvent {
  serverId: string;
  stream: "stdout" | "stderr";
  line: string;
}

export interface DevServerUrlEvent {
  serverId: string;
  url: string;
}

export interface DevServerExitedEvent {
  serverId: string;
}

export interface RuntimeLogEvent {
  stream: string;
  line: string;
  replaceLast?: boolean;
}

export function isTauriEnvironment(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function pickWorkspaceFolder(): Promise<string | null> {
  if (!isTauriEnvironment()) {
    return null;
  }
  const selected = await open({
    directory: true,
    multiple: false,
    title: "Open Project Workspace",
  });
  return typeof selected === "string" ? selected : null;
}

export function setWorkspacePath(path: string): Promise<ProjectStackReport> {
  return invoke<ProjectStackReport>("set_workspace_path", { path });
}

export function listWorkspaceTree(maxDepth = 5): Promise<FileTreeEntry[]> {
  return invoke<FileTreeEntry[]>("list_workspace_tree", { maxDepth });
}

export function getWorkspaceRepoMap(): Promise<string> {
  return invoke<string>("get_workspace_repo_map");
}

export function findWorkspaceFiles(pattern: string, maxResults?: number): Promise<string[]> {
  return invoke<string[]>("find_workspace_files", { pattern, maxResults });
}

export function lookupPackageApi(packageName: string, symbolQuery?: string): Promise<string> {
  return invoke<string>("lookup_package_api", { packageName, symbolQuery });
}

export function readWorkspaceFile(
  relativePath: string,
  startLine?: number,
  endLine?: number,
): Promise<string> {
  return invoke<string>("read_workspace_file", { relativePath, startLine, endLine });
}

export function listWorkspaceDirectory(relativePath?: string): Promise<string[]> {
  return invoke<string[]>("list_workspace_directory", { relativePath });
}

export function searchWorkspaceCode(
  query: string,
  caseSensitive = false,
): Promise<Array<{ relativePath: string; lineNumber: number; lineText: string }>> {
  return invoke("search_workspace_code", { query, caseSensitive });
}

export function previewWorkspaceEdit(
  relativePath: string,
  targetText: string,
  replacementText: string,
): Promise<EditDiffPreview> {
  return invoke<EditDiffPreview>("preview_workspace_edit", {
    relativePath,
    targetText,
    replacementText,
  });
}

export function previewWorkspaceWrite(
  relativePath: string,
  newContent: string,
): Promise<EditDiffPreview> {
  return invoke<EditDiffPreview>("preview_workspace_write", {
    relativePath,
    newContent,
  });
}

export function applyWorkspaceEdit(
  relativePath: string,
  targetText: string,
  replacementText: string,
): Promise<EditApplyResult> {
  return invoke<EditApplyResult>("apply_workspace_edit", {
    relativePath,
    targetText,
    replacementText,
  });
}

export function previewWorkspaceMultiEdit(
  relativePath: string,
  edits: FileEditOperation[],
): Promise<EditDiffPreview> {
  return invoke<EditDiffPreview>("preview_workspace_multi_edit", { relativePath, edits });
}

export function applyWorkspaceMultiEdit(
  relativePath: string,
  edits: FileEditOperation[],
): Promise<EditApplyResult> {
  return invoke<EditApplyResult>("apply_workspace_multi_edit", { relativePath, edits });
}

export function runQuickDiagnostics(relativePaths: string[]): Promise<string> {
  return invoke<string>("run_quick_diagnostics", { relativePaths });
}

export function writeWorkspaceFile(
  relativePath: string,
  content: string,
): Promise<EditApplyResult> {
  return invoke<EditApplyResult>("write_workspace_file", { relativePath, content });
}

export function listEditSnapshots(): Promise<FileSnapshot[]> {
  return invoke<FileSnapshot[]>("list_edit_snapshots");
}

export function restoreEditSnapshot(snapshotId: string): Promise<string> {
  return invoke<string>("restore_edit_snapshot", { snapshotId });
}

export function assessCommandSafety(command: string): Promise<CommandSafetyAssessment> {
  return invoke<CommandSafetyAssessment>("assess_command_safety", { command });
}

export function runWorkspaceCommand(
  command: string,
  timeoutSecs = 60,
): Promise<CommandExecutionResult> {
  return invoke<CommandExecutionResult>("run_workspace_command", { command, timeoutSecs });
}

export function checkLocalRuntime(baseUrl: string): Promise<RuntimeHealthReport> {
  return invoke<RuntimeHealthReport>("check_local_runtime", { baseUrl });
}

export function detectInstalledRuntimes(): Promise<InstalledRuntimesReport> {
  return invoke<InstalledRuntimesReport>("detect_installed_runtimes");
}

export function getLocalRuntimeStatus(): Promise<RuntimeStatusSnapshot> {
  return invoke<RuntimeStatusSnapshot>("get_local_runtime_status");
}

export function startLocalRuntime(request: RuntimeLaunchRequest): Promise<ManagedRuntimeStatus> {
  return invoke<ManagedRuntimeStatus>("start_local_runtime", { request });
}

export function stopLocalRuntime(): Promise<ManagedRuntimeStatus> {
  return invoke<ManagedRuntimeStatus>("stop_local_runtime");
}

export function pullOllamaModel(model: string): Promise<string> {
  return invoke<string>("pull_ollama_model", { model });
}

export function prepareMlxModel(baseUrl: string, model: string): Promise<void> {
  return invoke<void>("prepare_mlx_model", { baseUrl, model });
}

export function warmLocalModel(params: {
  baseUrl: string;
  backend?: RuntimeBackend;
  model: string;
  contextWindow: number;
}): Promise<string> {
  return invoke<string>("warm_local_model", params);
}

export function streamChatCompletion(request: {
  requestId: string;
  baseUrl: string;
  backend?: RuntimeBackend;
  model: string;
  temperature: number;
  contextWindow: number;
  maxTokens: number;
  disableThinking: boolean;
  messages: unknown[];
  tools: unknown[];
}): Promise<void> {
  return invoke<void>("stream_chat_completion", { request });
}

export function cancelChatStream(requestId: string): Promise<void> {
  return invoke<void>("cancel_chat_stream", { requestId });
}

export function completeChatOnce(request: {
  baseUrl: string;
  backend?: RuntimeBackend;
  model: string;
  temperature: number;
  contextWindow: number;
  maxTokens: number;
  disableThinking: boolean;
  messages: unknown[];
}): Promise<string> {
  return invoke<string>("complete_chat_once", { request });
}

export function listWorkspaceSessions(): Promise<WorkspaceSessionsSnapshot> {
  return invoke<WorkspaceSessionsSnapshot>("list_workspace_sessions");
}

export function loadWorkspaceSession(sessionId: string): Promise<StoredSession | null> {
  return invoke<StoredSession | null>("load_workspace_session", { sessionId });
}

export function saveWorkspaceSession(session: StoredSession): Promise<WorkspaceSessionsSnapshot> {
  return invoke<WorkspaceSessionsSnapshot>("save_workspace_session", { session });
}

export function deleteWorkspaceSession(sessionId: string): Promise<WorkspaceSessionsSnapshot> {
  return invoke<WorkspaceSessionsSnapshot>("delete_workspace_session", { sessionId });
}

export function startDevServer(command: string): Promise<RunningServerInfo> {
  return invoke<RunningServerInfo>("start_dev_server", { command });
}

export function stopDevServer(serverId: string): Promise<void> {
  return invoke<void>("stop_dev_server", { serverId });
}

export function getDevServerLogs(serverId?: string, maxLines?: number): Promise<string> {
  return invoke<string>("get_dev_server_logs", { serverId, maxLines });
}

export function listMemories(): Promise<MemorySnapshot> {
  return invoke<MemorySnapshot>("list_memories");
}

export function saveMemory(
  scope: MemoryScope,
  category: MemoryCategory,
  content: string,
  tags?: string[],
): Promise<MemoryEntry> {
  return invoke<MemoryEntry>("save_memory", { scope, category, content, tags });
}

export function deleteMemory(id: string, scope: MemoryScope): Promise<boolean> {
  return invoke<boolean>("delete_memory", { id, scope });
}

export function searchMemories(query: string): Promise<MemoryEntry[]> {
  return invoke<MemoryEntry[]>("search_memories", { query });
}

export function openPreviewBrowser(
  url: string,
  x: number,
  y: number,
  width: number,
  height: number,
): Promise<string> {
  return invoke<string>("open_preview_browser", { url, x, y, width, height });
}

export function updatePreviewBounds(
  x: number,
  y: number,
  width: number,
  height: number,
  visible: boolean,
): Promise<void> {
  return invoke<void>("update_preview_bounds", { x, y, width, height, visible });
}

export function reloadPreviewBrowser(): Promise<void> {
  return invoke<void>("reload_preview_browser");
}

export function openPreviewDevtools(): Promise<void> {
  return invoke<void>("open_preview_devtools");
}

export function closePreviewBrowser(): Promise<void> {
  return invoke<void>("close_preview_browser");
}

export function listenToStreamChunks(
  handler: (payload: StreamChunkEvent) => void,
): Promise<UnlistenFn> {
  return listen<StreamChunkEvent>("llm-stream-chunk", (event) => handler(event.payload));
}

export function listenToStreamFinished(
  handler: (payload: StreamFinishedEvent) => void,
): Promise<UnlistenFn> {
  return listen<StreamFinishedEvent>("llm-stream-finished", (event) => handler(event.payload));
}

export function listenToDevServerLogs(
  handler: (payload: DevServerLogEvent) => void,
): Promise<UnlistenFn> {
  return listen<DevServerLogEvent>("dev-server-log", (event) => handler(event.payload));
}

export function listenToDevServerUrls(
  handler: (payload: DevServerUrlEvent) => void,
): Promise<UnlistenFn> {
  return listen<DevServerUrlEvent>("dev-server-url", (event) => handler(event.payload));
}

export function listenToDevServerExits(
  handler: (payload: DevServerExitedEvent) => void,
): Promise<UnlistenFn> {
  return listen<DevServerExitedEvent>("dev-server-exited", (event) => handler(event.payload));
}

export function listenToRuntimeLogs(
  handler: (payload: RuntimeLogEvent) => void,
): Promise<UnlistenFn> {
  return listen<RuntimeLogEvent>("runtime-process-log", (event) => handler(event.payload));
}

export function listenToRuntimeStatus(
  handler: (payload: ManagedRuntimeStatus) => void,
): Promise<UnlistenFn> {
  return listen<ManagedRuntimeStatus>("runtime-process-status", (event) => handler(event.payload));
}
