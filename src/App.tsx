import { getCurrentWindow } from "@tauri-apps/api/window";
import { PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChatWorkspacePane } from "./components/ChatWorkspacePane";
import { FileTreeSidebar } from "./components/FileTreeSidebar";
import { PreviewAndServerPane } from "./components/PreviewAndServerPane";
import { SettingsDialog } from "./components/SettingsDialog";
import { runAgentConversationTurn } from "./lib/agent";
import {
  cancelChatStream,
  checkLocalRuntime,
  completeChatOnce,
  deleteMemory,
  deleteWorkspaceSession,
  detectInstalledRuntimes,
  getLocalRuntimeStatus,
  isTauriEnvironment,
  listEditSnapshots,
  listMemories,
  listWorkspaceSessions,
  listWorkspaceTree,
  listenToDevServerExits,
  listenToDevServerLogs,
  listenToDevServerUrls,
  listenToRuntimeLogs,
  listenToRuntimeStatus,
  loadWorkspaceSession,
  pickWorkspaceFolder,
  prepareMlxModel,
  pullOllamaModel,
  readWorkspaceFile,
  restoreEditSnapshot,
  saveMemory,
  saveWorkspaceSession,
  setWorkspacePath,
  startDevServer,
  startLocalRuntime,
  stopDevServer,
  stopLocalRuntime,
  warmLocalModel,
} from "./lib/bridge";
import {
  compactConversationTurns,
  computeContextUsageMetrics,
  deriveSessionTitle,
} from "./lib/context";
import { MlxModelProbe } from "./lib/mlxPreparation";
import { composeSystemPrompt } from "./lib/playbooks";
import {
  createRuntimeConfigFromProfile,
  extractPortFromBaseUrl,
  normalizeRuntimeConfig,
} from "./lib/profiles";
import {
  deriveRuntimeDisplayState,
  mlxProgressLog,
  type MlxPreparation,
} from "./lib/runtimeStatus";
import type {
  ApprovalMode,
  ChatTurn,
  ConversationCheckpoint,
  FileSnapshot,
  FileTreeEntry,
  InstalledRuntimesReport,
  LiveStreamStatus,
  ManagedRuntimeStatus,
  MascotMood,
  MemoryCategory,
  MemoryScope,
  MemorySnapshot,
  PendingApproval,
  PlaybookId,
  ProjectStackReport,
  RunningServerInfo,
  RuntimeConfig,
  RuntimeHealthReport,
  SessionSummaryInfo,
  ToolCallRecord,
} from "./types/studio";

const STORAGE_KEY_CONFIG = "macchiato.runtimeConfig.v1";

type SelectedConfig = RuntimeConfig & { mlxTargetConfirmed?: boolean };

function loadInitialRuntimeConfig(): SelectedConfig {
  try {
    const saved = localStorage.getItem(STORAGE_KEY_CONFIG);
    if (saved) {
      const raw = JSON.parse(saved) as Partial<SelectedConfig>;
      const config = normalizeRuntimeConfig(raw);
      if (config.backend !== "mlx") return config;
      return {
        ...config,
        mlxTargetConfirmed: Boolean(
          raw.model?.trim() && raw.baseUrl?.trim() && raw.mlxTargetConfirmed !== false,
        ),
      };
    }
  } catch {}
  return createRuntimeConfigFromProfile("m4-pro-48gb");
}

export function App() {
  const [runtimeConfig, setRuntimeConfig] = useState<SelectedConfig>(loadInitialRuntimeConfig);
  const [runtimeHealth, setRuntimeHealth] = useState<RuntimeHealthReport | null>(null);
  const [isCheckingHealth, setIsCheckingHealth] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isLeftSidebarOpen, setIsLeftSidebarOpen] = useState(true);
  const [isRightPaneOpen, setIsRightPaneOpen] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const [stack, setStack] = useState<ProjectStackReport | null>(null);
  const [fileTree, setFileTree] = useState<FileTreeEntry[]>([]);
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [selectedFileContent, setSelectedFileContent] = useState<string | null>(null);

  const [activePlaybooks, setActivePlaybooks] = useState<PlaybookId[]>([
    "clean-code",
    "tdd",
    "frontend",
  ]);
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>("ask");
  const [mood, setMood] = useState<MascotMood>("idle");
  const [activeSessionId, setActiveSessionId] = useState<string>(() => crypto.randomUUID());
  const [sessionCreatedAt, setSessionCreatedAt] = useState(() => new Date().toISOString());
  const [sessions, setSessions] = useState<SessionSummaryInfo[]>([]);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [checkpoint, setCheckpoint] = useState<ConversationCheckpoint | null>(null);
  const [isCompacting, setIsCompacting] = useState(false);
  const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(null);
  const [snapshots, setSnapshots] = useState<FileSnapshot[]>([]);
  const [memories, setMemories] = useState<MemorySnapshot | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  const [liveStreamStatus, setLiveStreamStatus] = useState<LiveStreamStatus | null>(null);
  const activeStreamIdRef = useRef<string | null>(null);

  const [previewUrl, setPreviewUrl] = useState("http://localhost:3000");
  const [runningServers, setRunningServers] = useState<RunningServerInfo[]>([]);
  const [serverLogs, setServerLogs] = useState<
    Array<{ serverId: string; stream: "stdout" | "stderr"; line: string }>
  >([]);

  const [installedRuntimes, setInstalledRuntimes] = useState<InstalledRuntimesReport | null>(null);
  const [managedRuntime, setManagedRuntime] = useState<ManagedRuntimeStatus | null>(null);
  const managedRef = useRef<ManagedRuntimeStatus | null>(null);
  const [runtimeLogs, setRuntimeLogs] = useState<string[]>([]);
  const [isStartingRuntime, setIsStartingRuntime] = useState(false);
  const [isPullingModel, setIsPullingModel] = useState(false);
  const [runtimeActionMessage, setRuntimeActionMessage] = useState<string | null>(null);
  const [runtimeActionError, setRuntimeActionError] = useState<string | null>(null);
  const runtimeTimersRef = useRef<number[]>([]);
  const warmedModelKeyRef = useRef<string | null>(null);

  const targetRef = useRef(runtimeConfig);
  const healthVersion = useRef(0);
  const healthInFlight = useRef(false);
  const launcherBusy = useRef(false);
  const [mlxPreparation, setMlxPreparation] = useState<MlxPreparation | null>(null);
  const [mlxProgressLine, setMlxProgressLine] = useState<string | null>(null);
  const [mlxProbe] = useState(
    () =>
      new MlxModelProbe(prepareMlxModel, (state) => {
        setMlxProgressLine(null);
        setMlxPreparation(state);
      }),
  );

  const invalidateConnection = useCallback(
    (keepHealth = false) => {
      healthVersion.current++;
      healthInFlight.current = false;
      mlxProbe.reset();
      if (!keepHealth) setRuntimeHealth(null);
      setIsCheckingHealth(false);
    },
    [mlxProbe],
  );

  const changeConfig = useCallback(
    (next: RuntimeConfig, confirmMlx = false) => {
      const prev = targetRef.current;
      const changed =
        prev.backend !== next.backend || prev.model !== next.model || prev.baseUrl !== next.baseUrl;
      const selected: SelectedConfig = {
        ...next,
        mlxTargetConfirmed:
          next.backend === "mlx"
            ? confirmMlx || (!changed && prev.mlxTargetConfirmed === true)
            : undefined,
      };
      targetRef.current = selected;
      if (changed && (prev.backend === "mlx" || next.backend === "mlx")) {
        invalidateConnection(prev.backend === next.backend && prev.baseUrl === next.baseUrl);
      }
      setRuntimeConfig(selected);
    },
    [invalidateConnection],
  );

  const appendActivityLog = useCallback((line: string) => {
    setRuntimeLogs((previous) => [...previous.slice(-159), `[agent] ${line}`]);
  }, []);

  const handleClearRuntimeLogs = useCallback(() => {
    setRuntimeLogs([]);
  }, []);

  const refreshRuntimeHealth = useCallback(
    async (targetUrl: string, silent = false) => {
      const target = targetRef.current;
      if (
        targetUrl !== target.baseUrl ||
        launcherBusy.current ||
        (silent && (healthInFlight.current || mlxProbe.state?.phase === "preparing"))
      )
        return;
      const version = ++healthVersion.current;
      if (!isTauriEnvironment()) {
        setRuntimeHealth({
          connected: false,
          baseUrl: targetUrl,
          models: [],
          error: "Launch via pnpm tauri:dev for local Ollama/MLX runtime bridge",
        });
        return;
      }
      if (!silent) {
        setIsCheckingHealth(true);
      }
      healthInFlight.current = true;
      try {
        const report = await checkLocalRuntime(targetUrl);
        if (version !== healthVersion.current) return;
        setRuntimeHealth(report);
        if (!report.connected) mlxProbe.reset();
        else if (target.backend === "mlx" && target.mlxTargetConfirmed && target.model.trim()) {
          void mlxProbe.ensure(target.baseUrl, target.model);
        }
      } catch (error) {
        if (version !== healthVersion.current) return;
        mlxProbe.reset();
        setRuntimeHealth({
          connected: false,
          baseUrl: targetUrl,
          models: [],
          error: String(error),
        });
      } finally {
        if (version === healthVersion.current) {
          healthInFlight.current = false;
          setIsCheckingHealth(false);
        }
      }
    },
    [mlxProbe],
  );

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_CONFIG, JSON.stringify(runtimeConfig));
    } catch {}
  }, [runtimeConfig]);

  const refreshMemories = useCallback(async () => {
    if (!isTauriEnvironment()) {
      return;
    }
    try {
      const snapshot = await listMemories();
      setMemories(snapshot);
    } catch {}
  }, []);

  const refreshWorkspaceSessions = useCallback(async () => {
    if (!isTauriEnvironment()) {
      return;
    }
    try {
      const snapshot = await listWorkspaceSessions();
      setSessions(snapshot.sessions);
      if (snapshot.activeSession) {
        setActiveSessionId(snapshot.activeSession.id);
        setSessionCreatedAt(snapshot.activeSession.createdAt);
        setTurns(snapshot.activeSession.turns);
        setCheckpoint(snapshot.activeSession.checkpoint);
      } else {
        setActiveSessionId(crypto.randomUUID());
        setSessionCreatedAt(new Date().toISOString());
        setTurns([]);
        setCheckpoint(null);
      }
      setMood("idle");
    } catch {}
  }, []);

  const persistActiveSession = useCallback(
    async (
      nextTurns: ChatTurn[],
      nextCheckpoint: ConversationCheckpoint | null,
      sessionId: string,
      createdAt: string,
    ) => {
      if (!isTauriEnvironment() || nextTurns.length === 0) {
        return;
      }
      try {
        const snapshot = await saveWorkspaceSession({
          id: sessionId,
          title: deriveSessionTitle(nextTurns),
          turns: nextTurns,
          checkpoint: nextCheckpoint,
          createdAt,
          updatedAt: new Date().toISOString(),
        });
        setSessions(snapshot.sessions);
      } catch {}
    },
    [],
  );

  const initialBaseUrlRef = useRef(runtimeConfig.baseUrl);
  useEffect(() => {
    void refreshRuntimeHealth(initialBaseUrlRef.current);
    void refreshMemories();
    void refreshWorkspaceSessions();
  }, [refreshMemories, refreshRuntimeHealth, refreshWorkspaceSessions]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || !(event.metaKey || event.ctrlKey) || event.altKey) {
        return;
      }
      if (event.key.toLowerCase() !== "b") {
        return;
      }
      event.preventDefault();
      if (event.shiftKey) {
        setIsRightPaneOpen((previous) => !previous);
      } else {
        setIsLeftSidebarOpen((previous) => !previous);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  useEffect(() => {
    if (!isTauriEnvironment()) {
      return;
    }

    let unlistenLogs: (() => void) | null = null;
    let unlistenUrls: (() => void) | null = null;
    let unlistenExits: (() => void) | null = null;

    Promise.all([
      listenToDevServerLogs((payload) => {
        setServerLogs((previous) => [...previous.slice(-400), payload]);
      }),
      listenToDevServerUrls((payload) => {
        setRunningServers((previous) =>
          previous.map((server) =>
            server.id === payload.serverId ? { ...server, detectedUrl: payload.url } : server,
          ),
        );
        setPreviewUrl(payload.url);
      }),
      listenToDevServerExits((payload) => {
        setRunningServers((previous) =>
          previous.filter((server) => server.id !== payload.serverId),
        );
      }),
    ]).then(([logsOff, urlsOff, exitsOff]) => {
      unlistenLogs = logsOff;
      unlistenUrls = urlsOff;
      unlistenExits = exitsOff;
    });

    return () => {
      unlistenLogs?.();
      unlistenUrls?.();
      unlistenExits?.();
    };
  }, []);

  useEffect(() => {
    if (!isTauriEnvironment()) {
      return;
    }

    let cancelled = false;
    let unlistenRuntimeLogs: (() => void) | null = null;
    let unlistenRuntimeStatus: (() => void) | null = null;

    detectInstalledRuntimes()
      .then((report) => {
        if (!cancelled) {
          setInstalledRuntimes(report);
        }
      })
      .catch(() => {});

    let receivedStatus = false;
    getLocalRuntimeStatus()
      .then((snap) => {
        if (!cancelled && !receivedStatus) {
          managedRef.current = snap.status;
          setManagedRuntime(snap.status);
          setRuntimeLogs(snap.logs);
        }
      })
      .catch(() => {});

    Promise.all([
      listenToRuntimeLogs((payload) => {
        if (cancelled) return;
        if (
          mlxProbe.state?.phase === "preparing" &&
          (!managedRef.current?.backend || managedRef.current.backend === "mlx")
        ) {
          const progress = mlxProgressLog(payload.line);
          if (progress) setMlxProgressLine(progress);
        }
        const entry = `[${payload.stream}] ${payload.line}`;
        const prefix = `[${payload.stream}] `;
        setRuntimeLogs((previous) => {
          if (
            payload.replaceLast &&
            previous.length > 0 &&
            previous[previous.length - 1].startsWith(prefix)
          ) {
            return [...previous.slice(0, -1), entry];
          }
          return [...previous.slice(-159), entry];
        });
      }),
      listenToRuntimeStatus((payload) => {
        if (cancelled) return;
        receivedStatus = true;
        const prev = managedRef.current;
        if (
          targetRef.current.backend === "mlx" &&
          ((prev?.running && prev.backend === "mlx" && !payload.running) ||
            (payload.running && payload.backend === "mlx" && !prev?.running))
        )
          invalidateConnection();
        managedRef.current = payload;
        setManagedRuntime(payload);
      }),
    ])
      .then(([logsOff, statusOff]) => {
        if (cancelled) {
          logsOff();
          statusOff();
          return;
        }
        unlistenRuntimeLogs = logsOff;
        unlistenRuntimeStatus = statusOff;
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      unlistenRuntimeLogs?.();
      unlistenRuntimeStatus?.();
      for (const timerId of runtimeTimersRef.current) {
        window.clearTimeout(timerId);
      }
      runtimeTimersRef.current = [];
      healthVersion.current++;
      mlxProbe.reset();
    };
  }, [invalidateConnection, mlxProbe]);

  const refreshWorkspace = useCallback(async () => {
    if (!isTauriEnvironment()) {
      return;
    }
    const [tree, editHistory] = await Promise.all([listWorkspaceTree(5), listEditSnapshots()]);
    setFileTree(tree);
    setSnapshots(editHistory);
  }, []);

  const handlePickWorkspace = async () => {
    const folder = await pickWorkspaceFolder();
    if (!folder) {
      return;
    }
    const detectedStack = await setWorkspacePath(folder);
    setStack(detectedStack);
    const recommended = detectedStack.recommendedPlaybooks.filter(
      (id): id is PlaybookId =>
        id === "clean-code" || id === "tdd" || id === "frontend" || id === "backend",
    );
    if (recommended.length > 0) {
      setActivePlaybooks(recommended);
    }
    setSelectedFilePath(null);
    setSelectedFileContent(null);
    await Promise.all([refreshWorkspace(), refreshMemories(), refreshWorkspaceSessions()]);
  };

  const handleSaveMemory = useCallback(
    async (scope: MemoryScope, category: MemoryCategory, content: string, tags: string[]) => {
      if (!isTauriEnvironment()) {
        return;
      }
      await saveMemory(scope, category, content, tags);
      await refreshMemories();
    },
    [refreshMemories],
  );

  const handleDeleteMemory = useCallback(
    async (id: string, scope: MemoryScope) => {
      if (!isTauriEnvironment()) {
        return;
      }
      await deleteMemory(id, scope);
      await refreshMemories();
    },
    [refreshMemories],
  );

  const handleSelectFile = async (relativePath: string) => {
    try {
      const content = await readWorkspaceFile(relativePath, 1, 250);
      setSelectedFilePath(relativePath);
      setSelectedFileContent(content);
    } catch (err) {
      setSelectedFilePath(relativePath);
      setSelectedFileContent(err instanceof Error ? err.message : String(err));
    }
  };

  const handleTogglePlaybook = (id: PlaybookId) => {
    setActivePlaybooks((previous) =>
      previous.includes(id) ? previous.filter((item) => item !== id) : [...previous, id],
    );
  };

  const handleRequestApproval = useCallback(
    (approval: Omit<PendingApproval, "resolve">) =>
      new Promise<boolean>((resolve) => {
        setPendingApproval({
          ...approval,
          resolve: (approved) => {
            setPendingApproval(null);
            resolve(approved);
          },
        });
      }),
    [],
  );

  const modelAllowsInference = () => {
    const current = targetRef.current;
    if (current.backend !== "mlx" && runtimeConfig.backend !== "mlx") return true;
    return (
      current.backend === runtimeConfig.backend &&
      current.baseUrl === runtimeConfig.baseUrl &&
      current.model === runtimeConfig.model &&
      mlxProbe.state?.phase === "ready"
    );
  };

  const retryMlxPreparation = () => {
    const current = targetRef.current;
    if (
      current.backend === "mlx" &&
      current.mlxTargetConfirmed &&
      mlxProbe.state?.phase === "failed"
    ) {
      void mlxProbe.ensure(current.baseUrl, current.model, true);
    }
  };

  const handleSendMessage = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || isStreaming || !modelAllowsInference()) {
      return;
    }

    const userTurn: ChatTurn = {
      id: crypto.randomUUID(),
      role: "user",
      content: trimmed,
      toolCalls: [],
      createdAt: new Date().toISOString(),
    };
    const assistantTurnId = crypto.randomUUID();
    const placeholderAssistant: ChatTurn = {
      id: assistantTurnId,
      role: "assistant",
      content: "",
      toolCalls: [],
      createdAt: new Date().toISOString(),
    };

    const nextHistory = [...turns, userTurn];
    setTurns([...nextHistory, placeholderAssistant]);
    setIsStreaming(true);

    let latestCheckpoint = checkpoint;
    let latestAssistantContent = "";
    let latestToolCalls: ToolCallRecord[] = [];
    const currentSessionId = activeSessionId;
    const currentSessionCreatedAt = sessionCreatedAt;

    try {
      const result = await runAgentConversationTurn({
        history: nextHistory,
        runtimeConfig,
        activePlaybooks,
        projectStack: stack,
        approvalMode,
        memories,
        checkpoint,
        activeFilePath: selectedFilePath,
        activeServerUrl: runningServers.find((server) => server.detectedUrl)?.detectedUrl ?? null,
        callbacks: {
          onAssistantUpdate: (content, toolCalls) => {
            latestAssistantContent = content;
            latestToolCalls = toolCalls;
            setTurns((previous) =>
              previous.map((turn) =>
                turn.id === assistantTurnId ? { ...turn, content, toolCalls } : turn,
              ),
            );
          },
          onMoodChange: setMood,
          onRequestApproval: handleRequestApproval,
          onWorkspaceMutated: () => {
            void refreshWorkspace();
          },
          onMemoriesMutated: () => {
            void refreshMemories();
          },
          onOpenPreviewUrl: (url) => {
            setPreviewUrl(url);
            setIsRightPaneOpen(true);
          },
          onStreamIdAssigned: (requestId) => {
            activeStreamIdRef.current = requestId;
          },
          onCheckpointUpdated: (next) => {
            latestCheckpoint = next;
            setCheckpoint(next);
          },
          onStreamStatus: setLiveStreamStatus,
          onActivityLog: appendActivityLog,
        },
      });

      const finalTurns: ChatTurn[] = [
        ...nextHistory,
        {
          ...placeholderAssistant,
          content: result.content,
          toolCalls: result.toolCalls,
        },
      ];
      void persistActiveSession(
        finalTurns,
        latestCheckpoint,
        currentSessionId,
        currentSessionCreatedAt,
      );
    } catch (err) {
      const errorText = err instanceof Error ? err.message : String(err);
      setMood("error");
      const errorContent = latestAssistantContent
        ? `${latestAssistantContent}\n\nError: ${errorText}`
        : `Could not complete request: ${errorText}`;
      setTurns((previous) =>
        previous.map((turn) =>
          turn.id === assistantTurnId
            ? {
                ...turn,
                content: errorContent,
              }
            : turn,
        ),
      );
      const finalTurns: ChatTurn[] = [
        ...nextHistory,
        {
          ...placeholderAssistant,
          content: errorContent,
          toolCalls: latestToolCalls,
        },
      ];
      void persistActiveSession(
        finalTurns,
        latestCheckpoint,
        currentSessionId,
        currentSessionCreatedAt,
      );
    } finally {
      setIsStreaming(false);
      setLiveStreamStatus(null);
      activeStreamIdRef.current = null;
    }
  };

  const handleNewSession = () => {
    if (isStreaming) {
      return;
    }
    setActiveSessionId(crypto.randomUUID());
    setSessionCreatedAt(new Date().toISOString());
    setTurns([]);
    setCheckpoint(null);
    setMood("idle");
  };

  const handleSelectSession = async (sessionId: string) => {
    if (!isTauriEnvironment() || isStreaming || sessionId === activeSessionId) {
      return;
    }
    try {
      const loaded = await loadWorkspaceSession(sessionId);
      if (!loaded) {
        return;
      }
      setActiveSessionId(loaded.id);
      setSessionCreatedAt(loaded.createdAt);
      setTurns(loaded.turns);
      setCheckpoint(loaded.checkpoint);
      setMood("idle");
    } catch {}
  };

  const handleDeleteSession = async (sessionId: string) => {
    if (!isTauriEnvironment() || isStreaming) {
      return;
    }
    try {
      const snapshot = await deleteWorkspaceSession(sessionId);
      setSessions(snapshot.sessions);
      if (sessionId === activeSessionId) {
        if (snapshot.activeSession) {
          setActiveSessionId(snapshot.activeSession.id);
          setSessionCreatedAt(snapshot.activeSession.createdAt);
          setTurns(snapshot.activeSession.turns);
          setCheckpoint(snapshot.activeSession.checkpoint);
          setMood("idle");
        } else {
          handleNewSession();
        }
      }
    } catch {}
  };

  const handleManualCompact = async () => {
    if (isStreaming || isCompacting || !modelAllowsInference()) {
      return;
    }
    setIsCompacting(true);
    try {
      const nextCheckpoint = await compactConversationTurns({
        turns,
        previousCheckpoint: checkpoint,
        summarizeWithLlm: async (messages) =>
          isTauriEnvironment()
            ? await completeChatOnce({
                baseUrl: runtimeConfig.baseUrl,
                backend: runtimeConfig.backend,
                model: runtimeConfig.model,
                temperature: 0.1,
                contextWindow: runtimeConfig.contextWindow,
                maxTokens: 900,
                disableThinking: true,
                messages,
              })
            : null,
      });
      if (nextCheckpoint) {
        setCheckpoint(nextCheckpoint);
        await persistActiveSession(turns, nextCheckpoint, activeSessionId, sessionCreatedAt);
      }
    } finally {
      setIsCompacting(false);
    }
  };

  const contextUsage = useMemo(
    () =>
      computeContextUsageMetrics({
        systemPrompt: composeSystemPrompt(activePlaybooks, stack, memories),
        turns,
        checkpoint,
        contextWindow: runtimeConfig.contextWindow,
      }),
    [activePlaybooks, stack, memories, turns, checkpoint, runtimeConfig.contextWindow],
  );

  const handleStopStreaming = () => {
    const currentId = activeStreamIdRef.current;
    if (currentId && isTauriEnvironment()) {
      void cancelChatStream(currentId);
    }
    if (pendingApproval) {
      pendingApproval.resolve(false);
    }
    setIsStreaming(false);
    setLiveStreamStatus(null);
    setMood("idle");
  };

  const handleRestoreSnapshot = async (snapshotId: string) => {
    await restoreEditSnapshot(snapshotId);
    await refreshWorkspace();
  };

  const handleStartServer = async (command: string) => {
    if (!isTauriEnvironment()) {
      return;
    }
    const info = await startDevServer(command);
    setRunningServers((previous) => [...previous, info]);
  };

  const handleStopServer = async (serverId: string) => {
    if (!isTauriEnvironment()) {
      return;
    }
    await stopDevServer(serverId);
    setRunningServers((previous) => previous.filter((server) => server.id !== serverId));
  };

  const clearScheduledRuntimeTimers = useCallback(() => {
    for (const timerId of runtimeTimersRef.current) {
      window.clearTimeout(timerId);
    }
    runtimeTimersRef.current = [];
  }, []);

  const handleStartLocalRuntime = useCallback(async () => {
    setRuntimeActionMessage(null);
    setRuntimeActionError(null);
    clearScheduledRuntimeTimers();

    if (!isTauriEnvironment()) {
      setRuntimeActionError("Launching local runtimes requires the Macchiato desktop app.");
      return;
    }

    if (runtimeConfig.backend === "mlx") {
      if (!runtimeConfig.model.trim()) return;
      changeConfig(runtimeConfig, true);
      invalidateConnection();
    }
    launcherBusy.current = true;
    setIsStartingRuntime(true);
    setRuntimeLogs([]);
    try {
      const targetBaseUrl = runtimeConfig.baseUrl;
      const status = await startLocalRuntime({
        backend: runtimeConfig.backend,
        model: runtimeConfig.model,
        port: extractPortFromBaseUrl(targetBaseUrl, runtimeConfig.backend),
        contextWindow: runtimeConfig.contextWindow,
        modelPath: runtimeConfig.llamaModelPath,
      });
      managedRef.current = status;
      setManagedRuntime(status);
      setRuntimeActionMessage("Local runtime started. Waiting for health check...");
      for (const delay of [900, 2500, 5000]) {
        const timerId = window.setTimeout(() => {
          void refreshRuntimeHealth(targetBaseUrl, runtimeConfig.backend === "mlx");
        }, delay);
        runtimeTimersRef.current.push(timerId);
      }
    } catch (err) {
      setRuntimeActionError(err instanceof Error ? err.message : String(err));
    } finally {
      launcherBusy.current = false;
      setIsStartingRuntime(false);
    }
  }, [
    changeConfig,
    invalidateConnection,
    clearScheduledRuntimeTimers,
    refreshRuntimeHealth,
    runtimeConfig,
  ]);

  const handleStopLocalRuntime = useCallback(async () => {
    setRuntimeActionMessage(null);
    setRuntimeActionError(null);
    clearScheduledRuntimeTimers();

    if (!isTauriEnvironment()) {
      setRuntimeActionError("Stopping local runtimes requires the Macchiato desktop app.");
      return;
    }

    if (targetRef.current.backend === "mlx") invalidateConnection();
    launcherBusy.current = true;
    try {
      const status = await stopLocalRuntime();
      managedRef.current = status;
      setManagedRuntime(status);
      setRuntimeActionMessage("Local runtime stopped.");
      const targetBaseUrl = runtimeConfig.baseUrl;
      const timerId = window.setTimeout(() => {
        void refreshRuntimeHealth(targetBaseUrl);
      }, 400);
      runtimeTimersRef.current.push(timerId);
    } catch (err) {
      setRuntimeActionError(err instanceof Error ? err.message : String(err));
    } finally {
      launcherBusy.current = false;
    }
  }, [
    invalidateConnection,
    clearScheduledRuntimeTimers,
    refreshRuntimeHealth,
    runtimeConfig.baseUrl,
  ]);

  const handlePullOllamaModel = useCallback(async () => {
    setRuntimeActionMessage(null);
    setRuntimeActionError(null);

    if (!isTauriEnvironment()) {
      setRuntimeActionError("Pulling Ollama models requires the Macchiato desktop app.");
      return;
    }

    setIsPullingModel(true);
    try {
      const result = await pullOllamaModel(runtimeConfig.model);
      setRuntimeActionMessage(result);
      await refreshRuntimeHealth(runtimeConfig.baseUrl);
    } catch (err) {
      setRuntimeActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsPullingModel(false);
    }
  }, [refreshRuntimeHealth, runtimeConfig.baseUrl, runtimeConfig.model]);

  useEffect(() => {
    if (!isTauriEnvironment()) {
      return;
    }

    let cancelled = false;
    let unlistenResized: (() => void) | null = null;
    const appWindow = getCurrentWindow();

    const syncFullscreen = () => {
      void appWindow
        .isFullscreen()
        .then((fullscreen) => {
          if (!cancelled) {
            setIsFullscreen(fullscreen);
          }
        })
        .catch(() => {});
    };

    syncFullscreen();
    void appWindow
      .onResized(() => {
        syncFullscreen();
      })
      .then((unlisten) => {
        if (cancelled) {
          unlisten();
        } else {
          unlistenResized = unlisten;
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      unlistenResized?.();
    };
  }, []);

  const healthPollMs = runtimeConfig.backend === "mlx" && runtimeHealth?.connected ? 15000 : 2500;
  const shouldPollRuntimeHealth =
    isTauriEnvironment() &&
    ((runtimeConfig.backend === "mlx" &&
      runtimeConfig.mlxTargetConfirmed &&
      !isStreaming &&
      !isCompacting &&
      mlxPreparation?.phase !== "preparing") ||
      (Boolean(managedRuntime?.running) && !runtimeHealth?.connected) ||
      isPullingModel ||
      isStartingRuntime);

  useEffect(() => {
    if (!shouldPollRuntimeHealth) {
      return;
    }

    const intervalId = window.setInterval(() => {
      void refreshRuntimeHealth(runtimeConfig.baseUrl, true);
    }, healthPollMs);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [shouldPollRuntimeHealth, refreshRuntimeHealth, runtimeConfig.baseUrl, healthPollMs]);

  const runtimeDisplayState = useMemo(
    () =>
      deriveRuntimeDisplayState({
        runtimeConfig,
        runtimeHealth,
        managedRuntime,
        runtimeLogs:
          mlxPreparation?.phase === "preparing"
            ? mlxProgressLine
              ? [mlxProgressLine]
              : []
            : runtimeLogs,
        isCheckingHealth,
        isStartingRuntime,
        isPullingModel,
        runtimeActionError,
        mlxPreparation,
      }),
    [
      runtimeConfig,
      runtimeHealth,
      managedRuntime,
      runtimeLogs,
      isCheckingHealth,
      isStartingRuntime,
      isPullingModel,
      runtimeActionError,
      mlxPreparation,
      mlxProgressLine,
    ],
  );

  useEffect(() => {
    if (
      !isTauriEnvironment() ||
      runtimeDisplayState.phase !== "ready" ||
      runtimeConfig.backend !== "ollama" ||
      runtimeConfig.model.trim().length === 0
    ) {
      return;
    }

    const key = `${runtimeConfig.baseUrl}|${runtimeConfig.model}|${runtimeConfig.contextWindow}`;
    if (warmedModelKeyRef.current === key) {
      return;
    }

    warmedModelKeyRef.current = key;
    void warmLocalModel({
      baseUrl: runtimeConfig.baseUrl,
      backend: runtimeConfig.backend,
      model: runtimeConfig.model,
      contextWindow: runtimeConfig.contextWindow,
    }).catch(() => {});
  }, [
    runtimeConfig.backend,
    runtimeConfig.baseUrl,
    runtimeConfig.contextWindow,
    runtimeConfig.model,
    runtimeDisplayState.phase,
  ]);

  const reserveTrafficLightSpace = isTauriEnvironment() && !isFullscreen;

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[#12100e] text-[#f5efe8]">
      <div
        data-tauri-drag-region
        className={`relative flex h-9 shrink-0 items-center justify-between border-b border-amber-100/10 bg-[#14110f] pr-2.5 text-[11px] font-medium tracking-wide text-amber-200/75 select-none transition-[padding] duration-150 ${
          reserveTrafficLightSpace ? "pl-[78px]" : "pl-2.5"
        }`}
      >
        <button
          type="button"
          onClick={() => setIsLeftSidebarOpen((previous) => !previous)}
          title="Toggle workspace sidebar (⌘B)"
          aria-label="Toggle workspace sidebar (⌘B)"
          aria-pressed={isLeftSidebarOpen}
          className="relative z-10 rounded-md p-1 text-stone-400 transition hover:bg-amber-200/10 hover:text-amber-100"
        >
          {isLeftSidebarOpen ? (
            <PanelLeftClose className="h-4 w-4" />
          ) : (
            <PanelLeftOpen className="h-4 w-4" />
          )}
        </button>

        <span data-tauri-drag-region className="pointer-events-none absolute inset-x-0 text-center">
          Macchiato — Local Full-Stack AI Studio
        </span>

        <button
          type="button"
          onClick={() => setIsRightPaneOpen((previous) => !previous)}
          title="Toggle preview pane (⌘⇧B)"
          aria-label="Toggle preview pane (⌘⇧B)"
          aria-pressed={isRightPaneOpen}
          className="relative z-10 rounded-md p-1 text-stone-400 transition hover:bg-amber-200/10 hover:text-amber-100"
        >
          {isRightPaneOpen ? (
            <PanelRightClose className="h-4 w-4" />
          ) : (
            <PanelRightOpen className="h-4 w-4" />
          )}
        </button>
      </div>

      <main className="flex min-h-0 flex-1 overflow-hidden">
        <FileTreeSidebar
          isOpen={isLeftSidebarOpen}
          stack={stack}
          fileTree={fileTree}
          selectedFilePath={selectedFilePath}
          selectedFileContent={selectedFileContent}
          onPickWorkspace={handlePickWorkspace}
          onRefreshTree={() => void refreshWorkspace()}
          onSelectFile={(path) => void handleSelectFile(path)}
          onCloseFileViewer={() => {
            setSelectedFilePath(null);
            setSelectedFileContent(null);
          }}
        />

        <ChatWorkspacePane
          mood={mood}
          runtimeConfig={runtimeConfig}
          runtimeHealth={runtimeHealth}
          runtimeDisplayState={runtimeDisplayState}
          runtimeLogs={runtimeLogs}
          isStartingRuntime={isStartingRuntime}
          isPullingModel={isPullingModel}
          activePlaybooks={activePlaybooks}
          approvalMode={approvalMode}
          turns={turns}
          checkpoint={checkpoint}
          contextUsage={contextUsage}
          isCompacting={isCompacting}
          sessions={sessions}
          activeSessionId={activeSessionId}
          pendingApproval={pendingApproval}
          snapshots={snapshots}
          isStreaming={isStreaming}
          liveStreamStatus={liveStreamStatus}
          hasWorkspace={stack !== null}
          onTogglePlaybook={handleTogglePlaybook}
          onToggleApprovalMode={() =>
            setApprovalMode((previous) => (previous === "ask" ? "auto" : "ask"))
          }
          onOpenSettings={() => setIsSettingsOpen(true)}
          onStartLocalRuntime={handleStartLocalRuntime}
          onRetryPreparation={retryMlxPreparation}
          onPullOllamaModel={handlePullOllamaModel}
          onClearRuntimeLogs={handleClearRuntimeLogs}
          onSendMessage={(text) => void handleSendMessage(text)}
          onStopStreaming={handleStopStreaming}
          onRestoreSnapshot={(id) => void handleRestoreSnapshot(id)}
          onClearConversation={handleNewSession}
          onCompactContext={() => void handleManualCompact()}
          onNewSession={handleNewSession}
          onSelectSession={(sessionId) => void handleSelectSession(sessionId)}
          onDeleteSession={(sessionId) => void handleDeleteSession(sessionId)}
        />

        <PreviewAndServerPane
          isOpen={isRightPaneOpen}
          previewUrl={previewUrl}
          onChangePreviewUrl={setPreviewUrl}
          stack={stack}
          runningServers={runningServers}
          serverLogs={serverLogs}
          onStartServer={(command) => void handleStartServer(command)}
          onStopServer={(serverId) => void handleStopServer(serverId)}
          onClearLogs={() => setServerLogs([])}
          isModalOpen={isSettingsOpen}
        />
      </main>

      <SettingsDialog
        isOpen={isSettingsOpen}
        runtimeConfig={runtimeConfig}
        runtimeHealth={runtimeHealth}
        runtimeDisplayState={runtimeDisplayState}
        isCheckingHealth={isCheckingHealth}
        installedRuntimes={installedRuntimes}
        managedRuntime={managedRuntime}
        runtimeLogs={runtimeLogs}
        isStartingRuntime={isStartingRuntime}
        isPullingModel={isPullingModel}
        runtimeActionMessage={runtimeActionMessage}
        runtimeActionError={runtimeActionError}
        memories={memories}
        hasWorkspace={Boolean(stack)}
        onChangeConfig={changeConfig}
        onRefreshHealth={(url) => {
          changeConfig(targetRef.current, true);
          void refreshRuntimeHealth(url ?? targetRef.current.baseUrl);
        }}
        onStartLocalRuntime={handleStartLocalRuntime}
        onRetryPreparation={retryMlxPreparation}
        onStopLocalRuntime={handleStopLocalRuntime}
        onPullOllamaModel={handlePullOllamaModel}
        onSaveMemory={handleSaveMemory}
        onDeleteMemory={handleDeleteMemory}
        onClose={() => setIsSettingsOpen(false)}
      />
    </div>
  );
}
