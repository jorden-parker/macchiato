import { PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChatWorkspacePane } from "./components/ChatWorkspacePane";
import { FileTreeSidebar } from "./components/FileTreeSidebar";
import { PreviewAndServerPane } from "./components/PreviewAndServerPane";
import { SettingsDialog } from "./components/SettingsDialog";
import { runAgentConversationTurn } from "./lib/agent";
import {
  cancelChatStream,
  checkLocalRuntime,
  deleteMemory,
  isTauriEnvironment,
  listEditSnapshots,
  listMemories,
  listWorkspaceTree,
  listenToDevServerExits,
  listenToDevServerLogs,
  listenToDevServerUrls,
  pickWorkspaceFolder,
  readWorkspaceFile,
  restoreEditSnapshot,
  saveMemory,
  setWorkspacePath,
  startDevServer,
  stopDevServer,
} from "./lib/bridge";
import { createRuntimeConfigFromProfile, normalizeRuntimeConfig } from "./lib/profiles";
import type {
  ApprovalMode,
  ChatTurn,
  FileSnapshot,
  FileTreeEntry,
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
} from "./types/studio";

const STORAGE_KEY_CONFIG = "macchiato.runtimeConfig.v1";

function loadInitialRuntimeConfig(): RuntimeConfig {
  try {
    const saved = localStorage.getItem(STORAGE_KEY_CONFIG);
    if (saved) {
      return normalizeRuntimeConfig(JSON.parse(saved) as Partial<RuntimeConfig>);
    }
  } catch {}
  return createRuntimeConfigFromProfile("m4-pro-48gb");
}

export function App() {
  const [runtimeConfig, setRuntimeConfig] = useState<RuntimeConfig>(loadInitialRuntimeConfig);
  const [runtimeHealth, setRuntimeHealth] = useState<RuntimeHealthReport | null>(null);
  const [isCheckingHealth, setIsCheckingHealth] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isLeftSidebarOpen, setIsLeftSidebarOpen] = useState(true);
  const [isRightPaneOpen, setIsRightPaneOpen] = useState(true);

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
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(null);
  const [snapshots, setSnapshots] = useState<FileSnapshot[]>([]);
  const [memories, setMemories] = useState<MemorySnapshot | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  const activeStreamIdRef = useRef<string | null>(null);

  const [previewUrl, setPreviewUrl] = useState("http://localhost:3000");
  const [runningServers, setRunningServers] = useState<RunningServerInfo[]>([]);
  const [serverLogs, setServerLogs] = useState<
    Array<{ serverId: string; stream: "stdout" | "stderr"; line: string }>
  >([]);

  const refreshRuntimeHealth = useCallback(async (targetUrl: string) => {
    if (!isTauriEnvironment()) {
      setRuntimeHealth({
        connected: false,
        baseUrl: targetUrl,
        models: [],
        error: "Launch via pnpm tauri:dev for local Ollama/MLX runtime bridge",
      });
      return;
    }
    setIsCheckingHealth(true);
    try {
      const report = await checkLocalRuntime(targetUrl);
      setRuntimeHealth(report);
    } finally {
      setIsCheckingHealth(false);
    }
  }, []);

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

  const initialBaseUrlRef = useRef(runtimeConfig.baseUrl);
  useEffect(() => {
    void refreshRuntimeHealth(initialBaseUrlRef.current);
    void refreshMemories();
  }, [refreshMemories, refreshRuntimeHealth]);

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
    await Promise.all([refreshWorkspace(), refreshMemories()]);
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

  const handleSendMessage = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || isStreaming) {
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

    try {
      await runAgentConversationTurn({
        history: nextHistory,
        runtimeConfig,
        activePlaybooks,
        projectStack: stack,
        approvalMode,
        memories,
        activeFilePath: selectedFilePath,
        activeServerUrl: runningServers.find((server) => server.detectedUrl)?.detectedUrl ?? null,
        callbacks: {
          onAssistantUpdate: (content, toolCalls) => {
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
        },
      });
    } catch (err) {
      const errorText = err instanceof Error ? err.message : String(err);
      setMood("error");
      setTurns((previous) =>
        previous.map((turn) =>
          turn.id === assistantTurnId
            ? {
                ...turn,
                content: turn.content
                  ? `${turn.content}\n\nError: ${errorText}`
                  : `Could not complete request: ${errorText}`,
              }
            : turn,
        ),
      );
    } finally {
      setIsStreaming(false);
      activeStreamIdRef.current = null;
    }
  };

  const handleStopStreaming = () => {
    const currentId = activeStreamIdRef.current;
    if (currentId && isTauriEnvironment()) {
      void cancelChatStream(currentId);
    }
    if (pendingApproval) {
      pendingApproval.resolve(false);
    }
    setIsStreaming(false);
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

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[#12100e] text-[#f5efe8]">
      <div className="flex h-8 shrink-0 items-center justify-between border-b border-amber-100/10 bg-[#14110f] px-2.5 text-[11px] font-medium tracking-wide text-amber-200/75 select-none">
        <button
          type="button"
          onClick={() => setIsLeftSidebarOpen((previous) => !previous)}
          title="Toggle workspace sidebar (⌘B)"
          aria-label="Toggle workspace sidebar (⌘B)"
          aria-pressed={isLeftSidebarOpen}
          className="rounded-md p-1 text-stone-400 transition hover:bg-amber-200/10 hover:text-amber-100"
        >
          {isLeftSidebarOpen ? (
            <PanelLeftClose className="h-4 w-4" />
          ) : (
            <PanelLeftOpen className="h-4 w-4" />
          )}
        </button>

        <span>Macchiato — Local Full-Stack AI Studio</span>

        <button
          type="button"
          onClick={() => setIsRightPaneOpen((previous) => !previous)}
          title="Toggle preview pane (⌘⇧B)"
          aria-label="Toggle preview pane (⌘⇧B)"
          aria-pressed={isRightPaneOpen}
          className="rounded-md p-1 text-stone-400 transition hover:bg-amber-200/10 hover:text-amber-100"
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
          activePlaybooks={activePlaybooks}
          approvalMode={approvalMode}
          turns={turns}
          pendingApproval={pendingApproval}
          snapshots={snapshots}
          isStreaming={isStreaming}
          hasWorkspace={stack !== null}
          onTogglePlaybook={handleTogglePlaybook}
          onToggleApprovalMode={() =>
            setApprovalMode((previous) => (previous === "ask" ? "auto" : "ask"))
          }
          onOpenSettings={() => setIsSettingsOpen(true)}
          onSendMessage={(text) => void handleSendMessage(text)}
          onStopStreaming={handleStopStreaming}
          onRestoreSnapshot={(id) => void handleRestoreSnapshot(id)}
          onClearConversation={() => {
            setTurns([]);
            setMood("idle");
          }}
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
        isCheckingHealth={isCheckingHealth}
        memories={memories}
        hasWorkspace={Boolean(stack)}
        onChangeConfig={setRuntimeConfig}
        onRefreshHealth={(url) => void refreshRuntimeHealth(url ?? runtimeConfig.baseUrl)}
        onSaveMemory={handleSaveMemory}
        onDeleteMemory={handleDeleteMemory}
        onClose={() => setIsSettingsOpen(false)}
      />
    </div>
  );
}
