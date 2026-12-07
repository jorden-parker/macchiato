import {
  AlertTriangle,
  Archive,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  Loader2,
  Minimize2,
  Plus,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { ENGINEERING_PLAYBOOKS } from "../lib/playbooks";
import type { RuntimeDisplayPhase, RuntimeDisplayState } from "../lib/runtimeStatus";
import type {
  ApprovalMode,
  ChatTurn,
  ContextUsageMetrics,
  ConversationCheckpoint,
  FileSnapshot,
  LiveStreamStatus,
  MascotMood,
  PendingApproval,
  PlaybookId,
  RuntimeConfig,
  RuntimeHealthReport,
  SessionSummaryInfo,
  ToolCallRecord,
} from "../types/studio";
import { getMoodStatusLabel, MacchiatoMascot } from "./MacchiatoMascot";
import { UnifiedDiffView } from "./UnifiedDiffView";

interface ChatWorkspacePaneProps {
  mood: MascotMood;
  runtimeConfig: RuntimeConfig;
  runtimeHealth?: RuntimeHealthReport | null;
  runtimeDisplayState: RuntimeDisplayState;
  runtimeLogs: string[];
  isStartingRuntime: boolean;
  isPullingModel: boolean;
  activePlaybooks: PlaybookId[];
  approvalMode: ApprovalMode;
  turns: ChatTurn[];
  checkpoint: ConversationCheckpoint | null;
  contextUsage: ContextUsageMetrics;
  isCompacting: boolean;
  sessions: SessionSummaryInfo[];
  activeSessionId: string;
  pendingApproval: PendingApproval | null;
  snapshots: FileSnapshot[];
  isStreaming: boolean;
  liveStreamStatus: LiveStreamStatus | null;
  hasWorkspace: boolean;
  onTogglePlaybook: (id: PlaybookId) => void;
  onToggleApprovalMode: () => void;
  onOpenSettings: () => void;
  onStartLocalRuntime: () => void;
  onRetryPreparation: () => void;
  onPullOllamaModel: () => void;
  onClearRuntimeLogs: () => void;
  onSendMessage: (text: string) => void;
  onStopStreaming: () => void;
  onRestoreSnapshot: (snapshotId: string) => void;
  onClearConversation: () => void;
  onCompactContext: () => void;
  onNewSession: () => void;
  onSelectSession: (sessionId: string) => void;
  onDeleteSession: (sessionId: string) => void;
}

const PHASE_DOT_STYLES: Record<RuntimeDisplayPhase, string> = {
  connected: "bg-amber-400",
  preparing: "bg-amber-400 animate-pulse",
  ready: "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.7)]",
  downloading: "bg-amber-400 animate-pulse shadow-[0_0_8px_rgba(251,191,36,0.7)]",
  starting: "bg-amber-400 animate-pulse shadow-[0_0_8px_rgba(251,191,36,0.7)]",
  model_missing: "bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.7)]",
  error: "bg-rose-400 shadow-[0_0_8px_rgba(251,113,133,0.6)]",
  disconnected: "bg-rose-400 shadow-[0_0_8px_rgba(251,113,133,0.6)]",
};

const BANNER_TONE_STYLES: Record<RuntimeDisplayPhase, string> = {
  connected: "border-amber-400/25 bg-amber-500/10",
  preparing: "border-amber-400/25 bg-amber-500/10",
  ready: "border-emerald-400/25 bg-emerald-500/10",
  downloading: "border-amber-400/25 bg-amber-500/10",
  starting: "border-amber-400/25 bg-amber-500/10",
  model_missing: "border-amber-400/25 bg-amber-500/10",
  error: "border-rose-400/30 bg-rose-500/10",
  disconnected: "border-amber-100/10 bg-[#161311]",
};

function RuntimePhaseIcon({ phase }: { phase: RuntimeDisplayPhase }) {
  if (phase === "downloading" || phase === "starting" || phase === "preparing") {
    return <Loader2 className="h-4 w-4 shrink-0 animate-spin text-amber-300" />;
  }
  if (phase === "model_missing") {
    return <Download className="h-4 w-4 shrink-0 text-amber-300" />;
  }
  if (phase === "error") {
    return <AlertTriangle className="h-4 w-4 shrink-0 text-rose-300" />;
  }
  return <Terminal className="h-4 w-4 shrink-0 text-stone-400" />;
}

const TOOL_STATUS_STYLES: Record<ToolCallRecord["status"], string> = {
  pending: "border-amber-400/30 bg-amber-500/10 text-amber-200",
  approved: "border-emerald-400/30 bg-emerald-500/10 text-emerald-200",
  rejected: "border-rose-400/30 bg-rose-500/10 text-rose-200",
  running: "border-amber-300/40 bg-amber-500/20 text-amber-100",
  completed: "border-emerald-400/25 bg-emerald-500/10 text-emerald-300",
  error: "border-rose-400/35 bg-rose-500/15 text-rose-300",
};

function renderInlineSegments(text: string) {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g).map((part, position) => ({
    key: `seg-${position}-${part.slice(0, 12)}`,
    part,
  }));
  return parts.map(({ key, part }) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return (
        <code
          key={key}
          className="rounded bg-[#0d0b0a] px-1.5 py-0.5 font-mono text-[11px] text-amber-200"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return (
        <strong key={key} className="font-semibold text-amber-50">
          {part.slice(2, -2)}
        </strong>
      );
    }
    return <span key={key}>{part}</span>;
  });
}

function AssistantMessageBody({ content }: { content: string }) {
  const blocks = content.split(/(```[\s\S]*?```)/g).map((block, position) => ({
    key: `blk-${position}-${block.slice(0, 16)}`,
    block,
  }));

  return (
    <div className="space-y-2 text-[13px] leading-relaxed text-stone-200">
      {blocks.map(({ key, block }) => {
        if (block.startsWith("```") && block.endsWith("```")) {
          const firstNewline = block.indexOf("\n");
          const language = firstNewline > 3 ? block.slice(3, firstNewline).trim() : "";
          const code = firstNewline !== -1 ? block.slice(firstNewline + 1, -3) : block.slice(3, -3);

          return (
            <div
              key={key}
              className="overflow-hidden rounded-xl border border-amber-100/10 bg-[#0d0b0a]"
            >
              {language && (
                <div className="border-b border-amber-100/10 bg-[#14110f] px-3 py-1 font-mono text-[10px] uppercase tracking-wider text-stone-400">
                  {language}
                </div>
              )}
              <pre className="overflow-x-auto p-3 font-mono text-[11px] leading-relaxed text-amber-50">
                {code}
              </pre>
            </div>
          );
        }

        if (!block.trim()) {
          return null;
        }

        return (
          <div key={key} className="whitespace-pre-wrap break-words">
            {renderInlineSegments(block)}
          </div>
        );
      })}
    </div>
  );
}

interface ToolCallCardProps {
  toolCall: ToolCallRecord;
  isExpanded: boolean;
  onToggleExpand: () => void;
  onRestoreSnapshot: (snapshotId: string) => void;
}

function ToolCallCard({
  toolCall,
  isExpanded,
  onToggleExpand,
  onRestoreSnapshot,
}: ToolCallCardProps) {
  return (
    <div className="overflow-hidden rounded-xl border border-amber-100/10 bg-[#161311]">
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <button
          type="button"
          onClick={onToggleExpand}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          {isExpanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-stone-400" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-stone-400" />
          )}
          <Wrench className="h-3.5 w-3.5 shrink-0 text-amber-400/80" />
          <span className="truncate font-mono text-xs font-medium text-amber-100">
            {toolCall.name}
          </span>
          <span
            className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium capitalize ${TOOL_STATUS_STYLES[toolCall.status]}`}
          >
            {toolCall.status}
          </span>
        </button>

        {toolCall.snapshotId && (
          <button
            type="button"
            onClick={() => {
              if (toolCall.snapshotId) {
                onRestoreSnapshot(toolCall.snapshotId);
              }
            }}
            className="flex shrink-0 items-center gap-1 rounded-md border border-amber-300/20 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-200 transition hover:bg-amber-500/20"
          >
            <RotateCcw className="h-3 w-3" />
            Undo
          </button>
        )}
      </div>

      {isExpanded && (
        <div className="space-y-2 border-t border-amber-100/10 bg-[#12100e] px-3 py-2.5">
          {toolCall.safetyNote && (
            <div className="flex items-start gap-1.5 rounded-lg border border-amber-400/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
              <span>{toolCall.safetyNote}</span>
            </div>
          )}

          {toolCall.argumentsJson && (
            <div>
              <div className="mb-1 text-[10px] font-medium uppercase tracking-wider text-stone-500">
                Arguments
              </div>
              <pre className="max-h-32 overflow-auto rounded-lg border border-amber-100/10 bg-[#0d0b0a] p-2 font-mono text-[11px] text-stone-300">
                {toolCall.argumentsJson}
              </pre>
            </div>
          )}

          {toolCall.unifiedDiff && (
            <div>
              <div className="mb-1 text-[10px] font-medium uppercase tracking-wider text-stone-500">
                Diff
              </div>
              <UnifiedDiffView diffText={toolCall.unifiedDiff} />
            </div>
          )}

          {toolCall.output && (
            <div>
              <div className="mb-1 text-[10px] font-medium uppercase tracking-wider text-stone-500">
                Output
              </div>
              <pre className="max-h-44 overflow-auto whitespace-pre-wrap rounded-lg border border-amber-100/10 bg-[#0d0b0a] p-2 font-mono text-[11px] text-stone-300">
                {toolCall.output}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function ChatWorkspacePane({
  mood,
  runtimeConfig,
  runtimeDisplayState,
  runtimeLogs,
  isStartingRuntime,
  isPullingModel,
  activePlaybooks,
  approvalMode,
  turns,
  checkpoint,
  contextUsage,
  isCompacting,
  sessions,
  activeSessionId,
  pendingApproval,
  snapshots,
  isStreaming,
  liveStreamStatus,
  hasWorkspace,
  onTogglePlaybook,
  onToggleApprovalMode,
  onOpenSettings,
  onStartLocalRuntime,
  onRetryPreparation,
  onPullOllamaModel,
  onClearRuntimeLogs,
  onSendMessage,
  onStopStreaming,
  onRestoreSnapshot,
  onClearConversation,
  onCompactContext,
  onNewSession,
  onSelectSession,
  onDeleteSession,
}: ChatWorkspacePaneProps) {
  const [draft, setDraft] = useState("");
  const [expandedToolIds, setExpandedToolIds] = useState<Record<string, boolean>>({});
  const [isCheckpointExpanded, setIsCheckpointExpanded] = useState(false);
  const [isLogsDrawerOpen, setIsLogsDrawerOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const logsConsoleRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    if (turns.length > 0 || pendingApproval !== null || isStreaming) {
      scrollEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [turns.length, pendingApproval, isStreaming]);

  useEffect(() => {
    if (!isStreaming) {
      return;
    }
    setNowMs(Date.now());
    const intervalId = window.setInterval(() => {
      setNowMs(Date.now());
    }, 500);
    return () => {
      window.clearInterval(intervalId);
    };
  }, [isStreaming]);

  useEffect(() => {
    if (runtimeDisplayState.phase === "error" && runtimeLogs.length > 0) {
      setIsLogsDrawerOpen(true);
    }
  }, [runtimeDisplayState.phase, runtimeLogs.length]);

  useEffect(() => {
    if (isLogsDrawerOpen && runtimeLogs.length > 0 && logsConsoleRef.current) {
      logsConsoleRef.current.scrollTop = logsConsoleRef.current.scrollHeight;
    }
  }, [isLogsDrawerOpen, runtimeLogs]);

  const modelBlocked = runtimeConfig.backend === "mlx" && runtimeDisplayState.phase !== "ready";
  const statusLabel = modelBlocked ? runtimeDisplayState.shortLabel : getMoodStatusLabel(mood);
  const handleSubmit = () => {
    const trimmed = draft.trim();
    if (!trimmed || isStreaming || !hasWorkspace || modelBlocked) {
      return;
    }
    setDraft("");
    onSendMessage(trimmed);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      handleSubmit();
    }
  };

  const toggleToolExpanded = (toolCall: ToolCallRecord) => {
    const defaultExpanded = Boolean(toolCall.unifiedDiff || toolCall.status === "error");
    setExpandedToolIds((previous) => ({
      ...previous,
      [toolCall.id]: !(previous[toolCall.id] ?? defaultExpanded),
    }));
  };

  const latestSnapshot = snapshots.length > 0 ? snapshots[0] : null;
  const isSavedActiveSession = sessions.some((session) => session.id === activeSessionId);
  const usageToneClass =
    contextUsage.percentUsed >= 80
      ? "border-rose-400/35 bg-rose-500/15 text-rose-200"
      : contextUsage.percentUsed >= 60
        ? "border-amber-400/35 bg-amber-500/15 text-amber-200"
        : "border-emerald-400/30 bg-emerald-500/10 text-emerald-200";

  return (
    <section className="flex h-full min-w-0 flex-1 flex-col bg-[#12100e]">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-100/10 bg-[#161311] px-4 py-2.5">
        <div className="flex items-center gap-2.5">
          <MacchiatoMascot mood={mood} statusLabel={statusLabel} size={34} />
          <div>
            <div className="text-xs font-semibold tracking-wide text-amber-50">Macchiato</div>
            <div className="text-[11px] text-amber-200/75">{statusLabel}</div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onOpenSettings}
            title={`${runtimeDisplayState.headline} — ${runtimeDisplayState.detail}`}
            className="flex items-center gap-2 rounded-full border border-amber-100/15 bg-[#191512] px-3 py-1 text-xs text-amber-100 transition hover:border-amber-300/35 hover:bg-[#211b17]"
          >
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${PHASE_DOT_STYLES[runtimeDisplayState.phase]}`}
            />
            <span className="max-w-44 truncate font-mono text-[11px]">
              {runtimeConfig.model || "Select model"}
            </span>
            {runtimeDisplayState.phase !== "ready" && (
              <span
                className={`shrink-0 text-[10px] font-medium ${
                  runtimeDisplayState.phase === "error" ||
                  runtimeDisplayState.phase === "disconnected"
                    ? "text-rose-300/90"
                    : "text-amber-200/85"
                }`}
              >
                · {runtimeDisplayState.shortLabel}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={onToggleApprovalMode}
            className={`flex items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] font-medium transition ${
              approvalMode === "ask"
                ? "border-amber-300/30 bg-amber-500/15 text-amber-100 hover:bg-amber-500/25"
                : "border-emerald-400/30 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25"
            }`}
          >
            {approvalMode === "ask" ? (
              <>
                <ShieldAlert className="h-3.5 w-3.5 text-amber-300" />
                Ask before edits
              </>
            ) : (
              <>
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-300" />
                Auto-apply + Undo
              </>
            )}
          </button>

          <button
            type="button"
            onClick={onClearConversation}
            disabled={turns.length === 0 && !isStreaming}
            title="Clear conversation"
            className="flex items-center gap-1 rounded-lg border border-amber-100/10 bg-[#191512] px-2.5 py-1 text-[11px] text-stone-300 transition hover:border-amber-200/25 hover:text-amber-50 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Clear
          </button>

          <button
            type="button"
            onClick={() => setIsLogsDrawerOpen((previous) => !previous)}
            aria-expanded={isLogsDrawerOpen}
            title="Toggle live runtime & request logs"
            className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
              isLogsDrawerOpen
                ? "border-amber-400/45 bg-amber-500/20 text-amber-100"
                : "border-amber-100/10 bg-[#191512] text-stone-300 hover:border-amber-200/25 hover:text-amber-50"
            }`}
          >
            <Terminal className="h-3.5 w-3.5 text-amber-300/90" />
            <span>Logs</span>
            {isStreaming && (
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400" />
            )}
            {runtimeLogs.length > 0 && (
              <span className="rounded-full bg-amber-500/15 px-1.5 py-0.2 font-mono text-[10px] text-amber-200">
                {runtimeLogs.length}
              </span>
            )}
          </button>
        </div>
      </header>

      <div className="flex flex-wrap items-center gap-1.5 border-b border-amber-100/10 bg-[#161311]/70 px-4 py-2">
        <span className="mr-1 text-[10px] font-semibold uppercase tracking-wider text-stone-500">
          Playbooks
        </span>
        {ENGINEERING_PLAYBOOKS.map((playbook) => {
          const isActive = activePlaybooks.includes(playbook.id);
          return (
            <button
              key={playbook.id}
              type="button"
              title={playbook.shortDescription}
              onClick={() => onTogglePlaybook(playbook.id)}
              className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition ${
                isActive
                  ? "border-amber-400/45 bg-amber-500/20 text-amber-100"
                  : "border-amber-100/10 bg-[#191512] text-stone-400 hover:border-amber-200/25 hover:text-stone-200"
              }`}
            >
              {playbook.label}
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-100/10 bg-[#14110f] px-4 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-stone-500">
            Session
          </span>
          <select
            aria-label="Workspace sessions"
            value={activeSessionId}
            onChange={(event) => onSelectSession(event.target.value)}
            disabled={isStreaming}
            className="max-w-52 truncate rounded-lg border border-amber-100/10 bg-[#191512] px-2 py-1 text-[11px] text-amber-100 outline-none transition hover:border-amber-200/25 focus:border-amber-400/45 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {!isSavedActiveSession && (
              <option value={activeSessionId}>Current session (unsaved)</option>
            )}
            {sessions.map((session) => (
              <option key={session.id} value={session.id}>
                {session.title} ({session.turnCount}t)
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={onNewSession}
            disabled={isStreaming}
            title="Start a new session"
            className="flex items-center gap-1 rounded-lg border border-amber-100/10 bg-[#191512] px-2 py-1 text-[11px] font-medium text-stone-300 transition hover:border-amber-200/25 hover:text-amber-50 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Plus className="h-3 w-3" />
            New
          </button>

          {isSavedActiveSession && !isStreaming && (
            <button
              type="button"
              onClick={() => onDeleteSession(activeSessionId)}
              title="Delete saved session"
              aria-label="Delete saved session"
              className="flex items-center rounded-lg border border-rose-400/20 bg-rose-500/10 p-1 text-rose-300 transition hover:bg-rose-500/20"
            >
              <Trash2 className="h-3 w-3" />
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <span
            title={`${contextUsage.activeTurnCount} active turns · ${contextUsage.compactedTurnCount} compacted turns`}
            className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-medium ${usageToneClass}`}
          >
            ~{(contextUsage.estimatedTokens / 1000).toFixed(1)}K /{" "}
            {Math.round(contextUsage.contextWindow / 1024)}K ({contextUsage.percentUsed}%)
          </span>

          <button
            type="button"
            onClick={onCompactContext}
            disabled={
              modelBlocked || isStreaming || isCompacting || contextUsage.activeTurnCount <= 4
            }
            title="Summarize older turns into a working context checkpoint"
            className="flex items-center gap-1 rounded-lg border border-amber-100/10 bg-[#191512] px-2.5 py-1 text-[11px] font-medium text-amber-100 transition hover:border-amber-300/30 hover:bg-[#211b17] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Minimize2 className="h-3 w-3 text-amber-300" />
            {isCompacting ? "Compacting..." : "Compact"}
          </button>
        </div>
      </div>

      {isLogsDrawerOpen && (
        <div className="border-b border-amber-100/10 bg-[#0d0b0a]">
          <div className="flex items-center justify-between gap-2 border-b border-amber-100/10 bg-[#14110f] px-4 py-1.5">
            <div className="flex items-center gap-2">
              <Terminal className="h-3.5 w-3.5 text-amber-300" />
              <span className="text-[11px] font-semibold text-amber-100">
                Live Runtime &amp; Request Logs
              </span>
              <span className="rounded-full border border-amber-100/10 bg-[#191512] px-1.5 py-0.2 font-mono text-[10px] text-stone-400">
                {runtimeLogs.length}
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={onClearRuntimeLogs}
                disabled={runtimeLogs.length === 0}
                className="rounded-md border border-amber-100/10 bg-[#191512] px-2 py-0.5 text-[10px] font-medium text-stone-300 transition hover:border-amber-200/25 hover:text-amber-50 disabled:cursor-not-allowed disabled:opacity-40"
              >
                Clear
              </button>
              <button
                type="button"
                onClick={() => setIsLogsDrawerOpen(false)}
                aria-label="Close logs console"
                className="flex items-center gap-1 rounded-md border border-amber-100/10 bg-[#191512] px-2 py-0.5 text-[10px] font-medium text-stone-300 transition hover:border-amber-200/25 hover:text-amber-50"
              >
                <X className="h-3 w-3" />
                Close
              </button>
            </div>
          </div>

          <pre
            ref={logsConsoleRef}
            className="max-h-44 overflow-y-auto px-4 py-2 font-mono text-[10px] leading-relaxed whitespace-pre-wrap break-words text-stone-300"
          >
            {runtimeLogs.length > 0
              ? runtimeLogs.join("\n")
              : "No runtime or request logs yet. Output from the local runtime, model requests, and agent iterations appears here in real time."}
          </pre>
        </div>
      )}

      {runtimeDisplayState.showBanner && (
        <div className="border-b border-amber-100/10 bg-[#14110f]/80 px-4 py-2">
          <div
            className={`rounded-xl border px-3 py-2 ${BANNER_TONE_STYLES[runtimeDisplayState.phase]}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <RuntimePhaseIcon phase={runtimeDisplayState.phase} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-medium text-amber-50">
                    {runtimeDisplayState.headline}
                  </div>
                  <div className="truncate text-[11px] text-stone-300/85">
                    {runtimeDisplayState.detail}
                  </div>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {runtimeDisplayState.canRetryPreparation && (
                  <button
                    type="button"
                    className="rounded-lg bg-amber-500 px-2.5 py-1 text-[11px] font-semibold text-[#16110d]"
                    onClick={onRetryPreparation}
                  >
                    Retry preparation
                  </button>
                )}
                {runtimeDisplayState.canQuickPull && (
                  <button
                    type="button"
                    disabled={isPullingModel}
                    onClick={onPullOllamaModel}
                    className="inline-flex items-center gap-1 rounded-lg bg-amber-500 px-2.5 py-1 text-[11px] font-semibold text-[#16110d] transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Download className="h-3 w-3" />
                    {isPullingModel ? "Pulling..." : "Pull Model"}
                  </button>
                )}

                {runtimeDisplayState.canQuickStart && (
                  <button
                    type="button"
                    disabled={isStartingRuntime}
                    onClick={onStartLocalRuntime}
                    className="inline-flex items-center gap-1 rounded-lg bg-amber-500 px-2.5 py-1 text-[11px] font-semibold text-[#16110d] transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {isStartingRuntime ? "Starting..." : "Start Server"}
                  </button>
                )}

                {runtimeLogs.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setIsLogsDrawerOpen((previous) => !previous)}
                    className="inline-flex items-center gap-1 rounded-lg border border-amber-100/15 bg-[#191512] px-2 py-1 text-[11px] font-medium text-stone-300 transition hover:border-amber-200/30 hover:text-amber-100"
                  >
                    {isLogsDrawerOpen ? (
                      <ChevronDown className="h-3 w-3" />
                    ) : (
                      <ChevronRight className="h-3 w-3" />
                    )}
                    Logs
                  </button>
                )}

                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="rounded-lg border border-amber-100/15 bg-[#191512] px-2.5 py-1 text-[11px] font-medium text-amber-100 transition hover:border-amber-300/30 hover:bg-[#211b17]"
                >
                  Settings
                </button>
              </div>
            </div>

            {runtimeDisplayState.progressPercent !== null && (
              <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-amber-950/80">
                <div
                  className="h-full rounded-full bg-amber-400 transition-all duration-300"
                  style={{ width: `${runtimeDisplayState.progressPercent}%` }}
                />
              </div>
            )}
          </div>
        </div>
      )}

      <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4">
        {checkpoint && (
          <div className="overflow-hidden rounded-xl border border-amber-300/25 bg-[#161311]">
            <button
              type="button"
              onClick={() => setIsCheckpointExpanded((previous) => !previous)}
              className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition hover:bg-amber-200/5"
            >
              <div className="flex min-w-0 items-center gap-2">
                {isCheckpointExpanded ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-amber-300" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-amber-300" />
                )}
                <Archive className="h-3.5 w-3.5 shrink-0 text-amber-300" />
                <span className="truncate text-xs font-semibold text-amber-100">
                  Working Context Checkpoint
                </span>
              </div>
              <span className="shrink-0 rounded-full border border-amber-300/25 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-200">
                {checkpoint.compactedTurnCount} compacted{" "}
                {checkpoint.compactedTurnCount === 1 ? "turn" : "turns"}
              </span>
            </button>

            {isCheckpointExpanded && (
              <div className="border-t border-amber-100/10 bg-[#12100e] px-3.5 py-2.5">
                <AssistantMessageBody content={checkpoint.summary} />
              </div>
            )}
          </div>
        )}
        {turns.length === 0 && (
          <div className="mx-auto mt-10 max-w-md rounded-2xl border border-amber-100/10 bg-[#161311] p-6 text-center">
            <div className="mb-3 flex justify-center">
              <MacchiatoMascot mood={mood} statusLabel={statusLabel} size={52} />
            </div>
            <h3 className="text-sm font-semibold text-amber-50">
              {!hasWorkspace
                ? "Open a project folder to begin"
                : modelBlocked
                  ? "Waiting for the MLX model"
                  : "Ready to brew in your workspace"}
            </h3>
            <p className="mt-1.5 text-xs leading-relaxed text-stone-400">
              {hasWorkspace
                ? modelBlocked
                  ? "You can write a draft now and send it once the model is ready."
                  : "Ask Macchiato to inspect files, implement features, write tests, or run commands locally."
                : "Use the sidebar Open button to select a repository, then start prompting."}
            </p>
          </div>
        )}

        {turns.map((turn, turnIndex) => {
          if (turn.role === "user") {
            return (
              <div key={turn.id} className="flex justify-end">
                <div className="max-w-[85%] rounded-2xl rounded-br-sm border border-amber-400/25 bg-amber-500/15 px-4 py-2.5 text-[13px] leading-relaxed text-amber-50 whitespace-pre-wrap break-words">
                  {turn.content}
                </div>
              </div>
            );
          }

          const isActiveStreamingTurn = isStreaming && turnIndex === turns.length - 1;
          const elapsedSeconds = liveStreamStatus
            ? Math.max(0, (nowMs - liveStreamStatus.startedAt) / 1000).toFixed(1)
            : null;

          return (
            <div key={turn.id} className="space-y-2.5">
              {turn.content && (
                <div className="rounded-2xl border border-amber-100/10 bg-[#191512] px-4 py-3">
                  <AssistantMessageBody content={turn.content} />
                </div>
              )}

              {turn.toolCalls.length > 0 && (
                <div className="space-y-2">
                  {turn.toolCalls.map((toolCall) => {
                    const defaultExpanded = Boolean(
                      toolCall.unifiedDiff || toolCall.status === "error",
                    );
                    const isExpanded = expandedToolIds[toolCall.id] ?? defaultExpanded;
                    return (
                      <ToolCallCard
                        key={toolCall.id}
                        toolCall={toolCall}
                        isExpanded={isExpanded}
                        onToggleExpand={() => toggleToolExpanded(toolCall)}
                        onRestoreSnapshot={onRestoreSnapshot}
                      />
                    );
                  })}
                </div>
              )}

              {isActiveStreamingTurn && (
                <div className="rounded-xl border border-amber-400/25 bg-[#161311] px-3 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-amber-400" />
                      <span className="truncate text-[11px] font-medium text-amber-100">
                        {liveStreamStatus?.detail ?? "Preparing request..."}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-2 font-mono text-[10px] text-stone-400">
                      {elapsedSeconds !== null && <span>{elapsedSeconds}s</span>}
                      {liveStreamStatus && liveStreamStatus.chunkCount > 0 && (
                        <span>{liveStreamStatus.chunkCount} chunks</span>
                      )}
                      <button
                        type="button"
                        onClick={() => setIsLogsDrawerOpen(true)}
                        className="inline-flex items-center gap-1 rounded-md border border-amber-100/15 bg-[#191512] px-2 py-0.5 font-sans text-[10px] font-medium text-amber-200 transition hover:border-amber-300/35 hover:bg-[#211b17]"
                      >
                        <Terminal className="h-3 w-3" />
                        Logs
                      </button>
                    </div>
                  </div>

                  {liveStreamStatus?.phase === "thinking" && liveStreamStatus.reasoningSnippet && (
                    <div className="mt-1.5 truncate border-t border-amber-100/10 pt-1.5 text-[11px] italic text-stone-400">
                      {liveStreamStatus.reasoningSnippet}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}

        {pendingApproval && (
          <div className="rounded-2xl border border-amber-400/45 bg-[#191512] p-4 shadow-lg shadow-black/40">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <div className="rounded-lg bg-amber-500/20 p-2 text-amber-300">
                  <ShieldAlert className="h-4 w-4" />
                </div>
                <div>
                  <div className="text-xs font-semibold text-amber-50">
                    Approval Required ·{" "}
                    <span className="font-mono">{pendingApproval.toolName}</span>
                  </div>
                  <p className="mt-0.5 text-xs text-stone-300">{pendingApproval.summary}</p>
                </div>
              </div>
            </div>

            {pendingApproval.safetyReason && (
              <div className="mt-3 flex items-start gap-2 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <span>{pendingApproval.safetyReason}</span>
              </div>
            )}

            {pendingApproval.command && (
              <div className="mt-3 flex items-center gap-2 rounded-xl border border-amber-100/15 bg-[#0d0b0a] px-3 py-2 font-mono text-xs text-amber-100">
                <Terminal className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                <span className="overflow-x-auto whitespace-pre">{pendingApproval.command}</span>
              </div>
            )}

            {pendingApproval.unifiedDiff && (
              <div className="mt-3">
                <UnifiedDiffView diffText={pendingApproval.unifiedDiff} />
              </div>
            )}

            <div className="mt-3 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => pendingApproval.resolve(false)}
                className="flex items-center gap-1.5 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-200 transition hover:bg-rose-500/20"
              >
                <X className="h-3.5 w-3.5" />
                Reject
              </button>
              <button
                type="button"
                onClick={() => pendingApproval.resolve(true)}
                className="flex items-center gap-1.5 rounded-lg bg-amber-500 px-3.5 py-1.5 text-xs font-semibold text-[#12100e] transition hover:bg-amber-400"
              >
                <Check className="h-3.5 w-3.5" />
                Approve
              </button>
            </div>
          </div>
        )}

        <div ref={scrollEndRef} />
      </div>

      <div className="border-t border-amber-100/10 bg-[#161311] p-3">
        {latestSnapshot && (
          <div className="mb-2 flex items-center justify-between rounded-lg border border-amber-100/10 bg-[#191512] px-3 py-1.5 text-[11px]">
            <span className="truncate text-stone-400">
              Last edit:{" "}
              <span className="font-mono text-amber-200/90">{latestSnapshot.relativePath}</span>
            </span>
            <button
              type="button"
              onClick={() => onRestoreSnapshot(latestSnapshot.id)}
              className="ml-2 flex shrink-0 items-center gap-1 rounded-md bg-amber-500/15 px-2 py-0.5 font-medium text-amber-200 transition hover:bg-amber-500/25"
            >
              <RotateCcw className="h-3 w-3" />
              Undo
            </button>
          </div>
        )}

        <div className="flex items-end gap-2 rounded-2xl border border-amber-100/15 bg-[#191512] p-2 focus-within:border-amber-400/50">
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={handleKeyDown}
            rows={2}
            disabled={!hasWorkspace}
            placeholder={
              hasWorkspace
                ? "Ask Macchiato to edit code, run tests, or inspect the repo... (Enter to send, Shift+Enter for newline)"
                : "Open a workspace folder in the sidebar first..."
            }
            className="max-h-40 min-h-[44px] flex-1 resize-none bg-transparent px-2 py-1 text-xs leading-relaxed text-amber-50 placeholder-stone-500 outline-none disabled:cursor-not-allowed disabled:opacity-60"
          />

          {isStreaming ? (
            <button
              type="button"
              onClick={onStopStreaming}
              title="Stop streaming"
              className="flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-rose-500/20 px-3 text-xs font-medium text-rose-200 transition hover:bg-rose-500/30"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
              Stop
            </button>
          ) : (
            <button
              type="button"
              onClick={handleSubmit}
              disabled={modelBlocked || !hasWorkspace || draft.trim().length === 0}
              title="Send message"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-500 text-[#12100e] transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:bg-stone-800 disabled:text-stone-500"
            >
              <ArrowUp className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
