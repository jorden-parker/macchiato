import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import {
  Bug,
  ExternalLink,
  Globe,
  Laptop,
  Play,
  RotateCw,
  Server,
  Smartphone,
  Square,
  Tablet,
  Terminal,
  Trash2,
} from "lucide-react";
import {
  closePreviewBrowser,
  isTauriEnvironment,
  openPreviewBrowser,
  openPreviewDevtools,
  reloadPreviewBrowser,
  updatePreviewBounds,
} from "../lib/bridge";
import type { ProjectStackReport, RunningServerInfo, ViewportPreset } from "../types/studio";

interface ServerLogEntry {
  serverId: string;
  stream: "stdout" | "stderr";
  line: string;
}

interface PreviewAndServerPaneProps {
  isOpen?: boolean;
  previewUrl: string;
  onChangePreviewUrl: (url: string) => void;
  stack: ProjectStackReport | null;
  runningServers: RunningServerInfo[];
  serverLogs: ServerLogEntry[];
  onStartServer: (command: string) => void;
  onStopServer: (serverId: string) => void;
  onClearLogs: () => void;
  isModalOpen: boolean;
}

type PaneTab = "browser" | "server";

const DEFAULT_PREVIEW_URL = "http://localhost:3000";

const VIEWPORT_WIDTH_CLASSES: Record<ViewportPreset, string> = {
  desktop: "w-full",
  tablet: "w-[768px] max-w-full",
  mobile: "w-[390px] max-w-full",
};

const SCRIPT_PRIORITY = ["dev", "start", "preview", "test", "build", "lint"];

function sortScriptNames(scripts: Record<string, string>): string[] {
  return Object.keys(scripts).sort((left, right) => {
    const leftPriority = SCRIPT_PRIORITY.indexOf(left);
    const rightPriority = SCRIPT_PRIORITY.indexOf(right);
    if (leftPriority !== -1 && rightPriority !== -1) {
      return leftPriority - rightPriority;
    }
    if (leftPriority !== -1) {
      return -1;
    }
    if (rightPriority !== -1) {
      return 1;
    }
    return left.localeCompare(right);
  });
}

function formatScriptCommand(packageManager: string, scriptName: string): string {
  if (packageManager === "npm") {
    return `npm run ${scriptName}`;
  }
  return `${packageManager} ${scriptName}`;
}

export function PreviewAndServerPane({
  isOpen = true,
  previewUrl,
  onChangePreviewUrl,
  stack,
  runningServers,
  serverLogs,
  onStartServer,
  onStopServer,
  onClearLogs,
  isModalOpen,
}: PreviewAndServerPaneProps) {
  const inTauri = isTauriEnvironment();
  const normalizedPropUrl = previewUrl.trim() || DEFAULT_PREVIEW_URL;

  const [activeTab, setActiveTab] = useState<PaneTab>("browser");
  const [urlInput, setUrlInput] = useState<string>(normalizedPropUrl);
  const [viewport, setViewport] = useState<ViewportPreset>("desktop");
  const [iframeKey, setIframeKey] = useState<number>(0);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [customCommand, setCustomCommand] = useState<string>("");

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const logsEndRef = useRef<HTMLDivElement | null>(null);
  const lastNavigatedUrlRef = useRef<string | null>(null);

  useEffect(() => {
    setUrlInput(normalizedPropUrl);
  }, [normalizedPropUrl]);

  useEffect(() => {
    if (serverLogs.length > 0) {
      logsEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [serverLogs.length]);

  const navigateNativePreview = useCallback(
    (targetUrl: string) => {
      if (!inTauri || !isOpen) {
        return;
      }
      const container = viewportRef.current;
      if (!container) {
        return;
      }
      const rect = container.getBoundingClientRect();
      if (activeTab !== "browser" || isModalOpen || rect.width < 100 || rect.height < 100) {
        return;
      }
      lastNavigatedUrlRef.current = targetUrl;
      void openPreviewBrowser(targetUrl, rect.left, rect.top, rect.width, rect.height)
        .then(() => {
          setPreviewError(null);
        })
        .catch((error) => {
          setPreviewError(error instanceof Error ? error.message : String(error));
        });
    },
    [inTauri, isOpen, activeTab, isModalOpen],
  );

  useEffect(() => {
    if (!inTauri || !isOpen || activeTab !== "browser" || isModalOpen) {
      return;
    }
    if (lastNavigatedUrlRef.current !== normalizedPropUrl) {
      navigateNativePreview(normalizedPropUrl);
    }
  }, [inTauri, isOpen, activeTab, isModalOpen, normalizedPropUrl, navigateNativePreview]);

  useEffect(() => {
    if (!inTauri) {
      return;
    }
    if (!isOpen || activeTab !== "browser" || isModalOpen) {
      void updatePreviewBounds(0, 0, 0, 0, false).catch(() => undefined);
      return;
    }
    const container = viewportRef.current;
    if (!container) {
      void updatePreviewBounds(0, 0, 0, 0, false).catch(() => undefined);
      return;
    }

    const syncBounds = () => {
      const rect = container.getBoundingClientRect();
      const visible = rect.width >= 100 && rect.height >= 100;
      void updatePreviewBounds(rect.left, rect.top, rect.width, rect.height, visible).catch(
        () => undefined,
      );
    };

    syncBounds();
    const observer = new ResizeObserver(syncBounds);
    observer.observe(container);
    window.addEventListener("resize", syncBounds);

    return () => {
      observer.disconnect();
      window.removeEventListener("resize", syncBounds);
    };
  }, [inTauri, isOpen, activeTab, isModalOpen]);

  useEffect(() => {
    if (!inTauri) {
      return;
    }
    return () => {
      void updatePreviewBounds(0, 0, 0, 0, false).catch(() => undefined);
      void closePreviewBrowser().catch(() => undefined);
    };
  }, [inTauri]);

  const handleNavigateSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextUrl = urlInput.trim() || DEFAULT_PREVIEW_URL;
    setUrlInput(nextUrl);
    onChangePreviewUrl(nextUrl);

    if (inTauri) {
      navigateNativePreview(nextUrl);
    } else {
      setIframeKey((previous) => previous + 1);
    }
  };

  const handleReload = () => {
    if (inTauri) {
      void reloadPreviewBrowser().catch((error) => {
        setPreviewError(error instanceof Error ? error.message : String(error));
      });
      return;
    }
    setIframeKey((previous) => previous + 1);
  };

  const handleOpenDevtools = () => {
    if (!inTauri) {
      return;
    }
    void openPreviewDevtools().catch((error) => {
      setPreviewError(error instanceof Error ? error.message : String(error));
    });
  };

  const handleCustomCommandSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = customCommand.trim();
    if (!trimmed) {
      return;
    }
    setCustomCommand("");
    onStartServer(trimmed);
  };

  const packageManager = stack?.packageManager ?? "npm";
  const scriptNames = stack ? sortScriptNames(stack.scripts) : [];

  return (
    <aside
      className={
        isOpen
          ? "flex h-full w-[440px] shrink-0 flex-col border-l border-amber-100/10 bg-[#161311] xl:w-[520px]"
          : "hidden"
      }
    >
      <div className="flex items-center justify-between border-b border-amber-100/10 px-3 py-2">
        <div className="flex items-center gap-1 rounded-xl border border-amber-100/10 bg-[#12100e] p-1">
          <button
            type="button"
            onClick={() => setActiveTab("browser")}
            className={`flex items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-medium transition ${
              activeTab === "browser"
                ? "bg-amber-500/20 text-amber-100"
                : "text-stone-400 hover:text-stone-200"
            }`}
          >
            <Globe className="h-3.5 w-3.5" />
            Browser
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("server")}
            className={`flex items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-medium transition ${
              activeTab === "server"
                ? "bg-amber-500/20 text-amber-100"
                : "text-stone-400 hover:text-stone-200"
            }`}
          >
            <Server className="h-3.5 w-3.5" />
            Dev Server
            {runningServers.length > 0 && (
              <span className="rounded-full bg-emerald-500/20 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                {runningServers.length}
              </span>
            )}
          </button>
        </div>

        {activeTab === "browser" && (
          <div className="flex items-center gap-1 rounded-lg border border-amber-100/10 bg-[#12100e] p-1">
            <button
              type="button"
              onClick={() => setViewport("desktop")}
              title="Desktop viewport"
              className={`rounded-md p-1 transition ${
                viewport === "desktop"
                  ? "bg-amber-500/20 text-amber-200"
                  : "text-stone-400 hover:text-stone-200"
              }`}
            >
              <Laptop className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setViewport("tablet")}
              title="Tablet viewport"
              className={`rounded-md p-1 transition ${
                viewport === "tablet"
                  ? "bg-amber-500/20 text-amber-200"
                  : "text-stone-400 hover:text-stone-200"
              }`}
            >
              <Tablet className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setViewport("mobile")}
              title="Mobile viewport"
              className={`rounded-md p-1 transition ${
                viewport === "mobile"
                  ? "bg-amber-500/20 text-amber-200"
                  : "text-stone-400 hover:text-stone-200"
              }`}
            >
              <Smartphone className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>

      {activeTab === "browser" ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <form
            onSubmit={handleNavigateSubmit}
            className="flex items-center gap-1.5 border-b border-amber-100/10 bg-[#191512] px-3 py-2"
          >
            <input
              type="text"
              value={urlInput}
              onChange={(event) => setUrlInput(event.target.value)}
              placeholder={DEFAULT_PREVIEW_URL}
              className="min-w-0 flex-1 rounded-lg border border-amber-100/15 bg-[#12100e] px-2.5 py-1.5 font-mono text-xs text-amber-50 placeholder-stone-500 outline-none focus:border-amber-400/50"
            />
            <button
              type="submit"
              className="rounded-lg bg-amber-500 px-2.5 py-1.5 text-xs font-semibold text-[#12100e] transition hover:bg-amber-400"
            >
              Go
            </button>
            <button
              type="button"
              onClick={handleReload}
              title="Reload preview"
              className="rounded-lg border border-amber-100/15 bg-[#12100e] p-1.5 text-stone-300 transition hover:border-amber-200/30 hover:text-amber-100"
            >
              <RotateCw className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={handleOpenDevtools}
              disabled={!inTauri}
              title={inTauri ? "Open WebView DevTools" : "DevTools available in desktop app"}
              className="rounded-lg border border-amber-100/15 bg-[#12100e] p-1.5 text-stone-300 transition hover:border-amber-200/30 hover:text-amber-100 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Bug className="h-3.5 w-3.5" />
            </button>
          </form>

          {previewError && (
            <div className="border-b border-rose-400/25 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200">
              {previewError}
            </div>
          )}

          <div className="flex min-h-0 flex-1 justify-center overflow-hidden bg-[#12100e] p-2">
            <div
              ref={viewportRef}
              className={`h-full overflow-hidden rounded-xl border border-amber-100/10 bg-[#0d0b0a] transition-all ${VIEWPORT_WIDTH_CLASSES[viewport]}`}
            >
              {inTauri ? (
                <div className="flex h-full flex-col items-center justify-center p-4 text-center">
                  <Globe className="mb-2 h-6 w-6 text-amber-400/60" />
                  <div className="text-xs font-medium text-amber-100">
                    {isModalOpen ? "Preview paused while modal is open" : "Embedded Preview Active"}
                  </div>
                  <div className="mt-1 font-mono text-[11px] text-stone-400">
                    {normalizedPropUrl}
                  </div>
                </div>
              ) : (
                <iframe
                  key={iframeKey}
                  src={normalizedPropUrl}
                  title="Local Preview"
                  className="h-full w-full border-0 bg-white"
                />
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden p-3">
          <div className="space-y-2 rounded-xl border border-amber-100/10 bg-[#191512] p-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-amber-100">Quick Launch</span>
              <span className="font-mono text-[10px] text-stone-400">{packageManager}</span>
            </div>

            {scriptNames.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {scriptNames.map((scriptName) => {
                  const command = formatScriptCommand(packageManager, scriptName);
                  return (
                    <button
                      key={scriptName}
                      type="button"
                      onClick={() => onStartServer(command)}
                      title={stack?.scripts[scriptName]}
                      className="flex items-center gap-1 rounded-lg border border-amber-300/20 bg-amber-500/10 px-2.5 py-1 font-mono text-[11px] text-amber-200 transition hover:bg-amber-500/20"
                    >
                      <Play className="h-3 w-3 fill-current" />
                      {scriptName}
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="text-[11px] text-stone-400">
                No package scripts detected. Run a custom command below.
              </p>
            )}

            <form onSubmit={handleCustomCommandSubmit} className="flex items-center gap-1.5 pt-1">
              <div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-amber-100/15 bg-[#12100e] px-2.5 py-1.5 focus-within:border-amber-400/50">
                <Terminal className="h-3.5 w-3.5 shrink-0 text-stone-500" />
                <input
                  type="text"
                  value={customCommand}
                  onChange={(event) => setCustomCommand(event.target.value)}
                  placeholder={`${packageManager} run dev`}
                  className="min-w-0 flex-1 bg-transparent font-mono text-xs text-amber-50 placeholder-stone-500 outline-none"
                />
              </div>
              <button
                type="submit"
                disabled={customCommand.trim().length === 0}
                className="rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-[#12100e] transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:bg-stone-800 disabled:text-stone-500"
              >
                Start
              </button>
            </form>
          </div>

          {runningServers.length > 0 && (
            <div className="space-y-1.5 rounded-xl border border-amber-100/10 bg-[#191512] p-3">
              <div className="text-xs font-semibold text-amber-100">Running Processes</div>
              <div className="space-y-1.5">
                {runningServers.map((server) => {
                  const detectedUrl = server.detectedUrl;
                  return (
                    <div
                      key={server.id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-amber-100/10 bg-[#12100e] px-2.5 py-2"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.7)]" />
                          <span className="truncate font-mono text-xs text-amber-50">
                            {server.command}
                          </span>
                        </div>
                        {detectedUrl && (
                          <button
                            type="button"
                            onClick={() => {
                              onChangePreviewUrl(detectedUrl);
                              setActiveTab("browser");
                            }}
                            className="mt-1 flex items-center gap-1 font-mono text-[11px] text-amber-300 hover:text-amber-200"
                          >
                            <ExternalLink className="h-3 w-3" />
                            {detectedUrl}
                          </button>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={() => onStopServer(server.id)}
                        className="flex shrink-0 items-center gap-1 rounded-md border border-rose-400/30 bg-rose-500/10 px-2 py-1 text-[11px] font-medium text-rose-200 transition hover:bg-rose-500/20"
                      >
                        <Square className="h-3 w-3 fill-current" />
                        Stop
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-amber-100/10 bg-[#12100e]">
            <div className="flex items-center justify-between border-b border-amber-100/10 bg-[#191512] px-3 py-2">
              <span className="text-xs font-semibold text-amber-100">Server Output</span>
              <button
                type="button"
                onClick={onClearLogs}
                disabled={serverLogs.length === 0}
                className="flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-stone-400 transition hover:bg-amber-100/10 hover:text-amber-100 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Trash2 className="h-3 w-3" />
                Clear
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-3 font-mono text-[11px] leading-relaxed">
              {serverLogs.length === 0 ? (
                <div className="text-stone-500">
                  Launch a dev script or custom command to view live stdout/stderr output.
                </div>
              ) : (
                <div className="space-y-0.5">
                  {serverLogs
                    .map((entry, lineNumber) => ({
                      key: `${entry.serverId}-${lineNumber}-${entry.line.slice(0, 24)}`,
                      entry,
                    }))
                    .map(({ key, entry }) => (
                      <div
                        key={key}
                        className={`whitespace-pre-wrap break-all ${
                          entry.stream === "stderr" ? "text-rose-300" : "text-stone-300"
                        }`}
                      >
                        <span className="mr-2 text-stone-500">[{entry.serverId}]</span>
                        {entry.line}
                      </div>
                    ))}
                  <div ref={logsEndRef} />
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}
