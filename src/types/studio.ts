export type MascotMood = "idle" | "brewing" | "editing" | "testing" | "happy" | "error";

export type ApprovalMode = "ask" | "auto";

export type PlaybookId = "clean-code" | "tdd" | "frontend" | "backend";

export type ViewportPreset = "desktop" | "tablet" | "mobile";

export type RuntimeBackend = "ollama" | "mlx" | "llama_cpp" | "openai_compatible";

export type MemoryScope = "project" | "global";

export type MemoryCategory = "architecture" | "convention" | "preference" | "command" | "gotcha";

export interface ShadcnProjectInfo {
  style: string | null;
  rsc: boolean | null;
  tsx: boolean | null;
  baseColor: string | null;
  iconLibrary: string | null;
  uiAlias: string | null;
  utilsAlias: string | null;
  uiDir: string | null;
  installedComponents: string[];
}

export interface FileTreeEntry {
  name: string;
  relativePath: string;
  isDirectory: boolean;
  children: FileTreeEntry[];
}

export interface ProjectStackReport {
  workspacePath: string;
  projectName: string;
  languages: string[];
  frameworks: string[];
  stylingAndUi: string[];
  testRunners: string[];
  packageManager: string | null;
  scripts: Record<string, string>;
  recommendedPlaybooks: string[];
  frameworkVersions: Record<string, string>;
  nextRouter: string | null;
  tailwindVersion: number | null;
  shadcnConfig: ShadcnProjectInfo | null;
  projectRules: string | null;
  repoMap: string;
}

export interface RuntimeHealthReport {
  connected: boolean;
  baseUrl: string;
  models: string[];
  error: string | null;
}

export interface InstalledRuntimesReport {
  ollama: boolean;
  mlx: boolean;
  llamaCpp: boolean;
}

export interface ManagedRuntimeStatus {
  running: boolean;
  backend: string | null;
  model: string | null;
  baseUrl: string | null;
  commandPreview: string | null;
  pullingModel: string | null;
  lastError: string | null;
}

export interface RuntimeStatusSnapshot {
  status: ManagedRuntimeStatus;
  logs: string[];
}

export interface RuntimeLaunchRequest {
  backend: RuntimeBackend;
  model: string;
  port: number;
  contextWindow: number;
  modelPath?: string;
}

export interface HardwareProfile {
  id: string;
  label: string;
  subtitle: string;
  baseUrl: string;
  recommendedModel: string;
  contextWindow: number;
  maxTokens: number;
  temperature: number;
  disableThinking: boolean;
  backend: RuntimeBackend;
  adaptiveThinking: boolean;
  autoDiagnostics: boolean;
}

export interface RuntimeConfig {
  profileId: string;
  baseUrl: string;
  model: string;
  contextWindow: number;
  maxTokens: number;
  temperature: number;
  disableThinking: boolean;
  backend: RuntimeBackend;
  adaptiveThinking: boolean;
  autoDiagnostics: boolean;
  llamaModelPath?: string;
}

export interface MemoryEntry {
  id: string;
  scope: MemoryScope;
  category: MemoryCategory;
  content: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface MemorySnapshot {
  global: MemoryEntry[];
  project: MemoryEntry[];
  workspaceKey: string | null;
}

export interface FileEditOperation {
  targetText: string;
  replacementText: string;
}

export interface FileSnapshot {
  id: string;
  relativePath: string;
  previousContent: string | null;
  description: string;
  createdAt: string;
}

export interface EditDiffPreview {
  relativePath: string;
  unifiedDiff: string;
  isNewFile: boolean;
  occurrencesReplaced: number;
}

export interface EditApplyResult {
  relativePath: string;
  unifiedDiff: string;
  snapshotId: string;
}

export interface CommandExecutionResult {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface CommandSafetyAssessment {
  riskLevel: "safe" | "requiresExplicitApproval" | "blocked";
  reason: string | null;
}

export interface RunningServerInfo {
  id: string;
  command: string;
  detectedUrl: string | null;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  argumentsJson: string;
  status: "pending" | "approved" | "rejected" | "running" | "completed" | "error";
  output?: string;
  unifiedDiff?: string;
  snapshotId?: string;
  safetyNote?: string;
}

export interface ChatTurn {
  id: string;
  role: "user" | "assistant";
  content: string;
  toolCalls: ToolCallRecord[];
  createdAt: string;
}

export interface PendingApproval {
  toolCallId: string;
  toolName: string;
  summary: string;
  unifiedDiff?: string;
  command?: string;
  safetyReason?: string;
  resolve: (approved: boolean) => void;
}

export interface ConversationCheckpoint {
  summary: string;
  compactedTurnCount: number;
  compactedThroughTurnId: string;
  updatedAt: string;
}

export interface StoredSession {
  id: string;
  title: string;
  turns: ChatTurn[];
  checkpoint: ConversationCheckpoint | null;
  createdAt: string;
  updatedAt: string;
}

export interface SessionSummaryInfo {
  id: string;
  title: string;
  turnCount: number;
  hasCheckpoint: boolean;
  updatedAt: string;
}

export interface WorkspaceSessionsSnapshot {
  activeSession: StoredSession | null;
  sessions: SessionSummaryInfo[];
}

export interface ContextUsageMetrics {
  estimatedTokens: number;
  contextWindow: number;
  percentUsed: number;
  shouldAutoCompact: boolean;
  compactedTurnCount: number;
  activeTurnCount: number;
}

export type LiveStreamPhase =
  | "prefilling"
  | "thinking"
  | "streaming"
  | "tool_call"
  | "running_tools";

export interface LiveStreamStatus {
  iteration: number;
  phase: LiveStreamPhase;
  detail: string;
  startedAt: number;
  chunkCount: number;
  activeToolNames: string[];
  reasoningSnippet: string | null;
}
