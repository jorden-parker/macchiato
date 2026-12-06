export type MascotMood = "idle" | "brewing" | "editing" | "testing" | "happy" | "error";

export type ApprovalMode = "ask" | "auto";

export type PlaybookId = "clean-code" | "tdd" | "frontend" | "backend";

export type ViewportPreset = "desktop" | "tablet" | "mobile";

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
}

export interface RuntimeHealthReport {
  connected: boolean;
  baseUrl: string;
  models: string[];
  error: string | null;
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
}

export interface RuntimeConfig {
  profileId: string;
  baseUrl: string;
  model: string;
  contextWindow: number;
  maxTokens: number;
  temperature: number;
  disableThinking: boolean;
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
