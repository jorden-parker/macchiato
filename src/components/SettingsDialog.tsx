import {
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Shield,
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import {
  HARDWARE_PROFILES,
  buildRuntimeLaunchCommand,
  createRuntimeConfigFromProfile,
} from "../lib/profiles";
import type { RuntimeDisplayState } from "../lib/runtimeStatus";
import type {
  InstalledRuntimesReport,
  ManagedRuntimeStatus,
  MemoryCategory,
  MemoryEntry,
  MemoryScope,
  MemorySnapshot,
  RuntimeBackend,
  RuntimeConfig,
  RuntimeHealthReport,
} from "../types/studio";

interface SettingsDialogProps {
  isOpen: boolean;
  runtimeConfig: RuntimeConfig;
  runtimeHealth: RuntimeHealthReport | null;
  runtimeDisplayState?: RuntimeDisplayState;
  isCheckingHealth: boolean;
  installedRuntimes?: InstalledRuntimesReport | null;
  managedRuntime?: ManagedRuntimeStatus | null;
  runtimeLogs?: string[];
  isStartingRuntime?: boolean;
  isPullingModel?: boolean;
  runtimeActionMessage?: string | null;
  runtimeActionError?: string | null;
  memories: MemorySnapshot | null;
  hasWorkspace: boolean;
  onRetryPreparation: () => void;
  onChangeConfig: (next: RuntimeConfig, confirmMlx?: boolean) => void;
  onRefreshHealth: (baseUrl?: string) => void;
  onStartLocalRuntime?: () => void | Promise<void>;
  onStopLocalRuntime?: () => void | Promise<void>;
  onPullOllamaModel?: () => void | Promise<void>;
  onSaveMemory: (
    scope: MemoryScope,
    category: MemoryCategory,
    content: string,
    tags: string[],
  ) => Promise<void>;
  onDeleteMemory: (id: string, scope: MemoryScope) => Promise<void>;
  onClose: () => void;
}

const BACKEND_OPTIONS: Array<{ value: RuntimeBackend; label: string }> = [
  { value: "ollama", label: "Ollama" },
  { value: "mlx", label: "Pure MLX" },
  { value: "llama_cpp", label: "llama.cpp" },
  { value: "openai_compatible", label: "OpenAI-Compatible" },
];

const MEMORY_CATEGORIES: Array<{ value: MemoryCategory; label: string }> = [
  { value: "convention", label: "Convention" },
  { value: "architecture", label: "Architecture" },
  { value: "preference", label: "Preference" },
  { value: "command", label: "Command" },
  { value: "gotcha", label: "Gotcha" },
];

export function SettingsDialog({
  isOpen,
  runtimeConfig,
  runtimeHealth,
  runtimeDisplayState,
  isCheckingHealth,
  installedRuntimes = null,
  managedRuntime = null,
  runtimeLogs = [],
  isStartingRuntime = false,
  isPullingModel = false,
  runtimeActionMessage = null,
  runtimeActionError = null,
  memories,
  hasWorkspace,
  onRetryPreparation,
  onChangeConfig,
  onRefreshHealth,
  onStartLocalRuntime,
  onStopLocalRuntime,
  onPullOllamaModel,
  onSaveMemory,
  onDeleteMemory,
  onClose,
}: SettingsDialogProps) {
  const endpointInputId = useId();
  const backendSelectId = useId();
  const modelInputId = useId();
  const ggufPathInputId = useId();
  const contextWindowInputId = useId();
  const maxTokensInputId = useId();
  const temperatureInputId = useId();
  const memoryScopeId = useId();
  const memoryCategoryId = useId();
  const memoryContentId = useId();

  const [memoryScope, setMemoryScope] = useState<MemoryScope>(hasWorkspace ? "project" : "global");
  const [memoryCategory, setMemoryCategory] = useState<MemoryCategory>("convention");
  const [memoryContent, setMemoryContent] = useState("");
  const [isSavingMemory, setIsSavingMemory] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [copiedCommand, setCopiedCommand] = useState(false);
  const [showRuntimeLogs, setShowRuntimeLogs] = useState(false);
  const copiedTimeoutRef = useRef<number | null>(null);
  const prevLogCountRef = useRef(runtimeLogs.length);
  const logOutputRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    if (isStartingRuntime || isPullingModel) {
      setShowRuntimeLogs(true);
    }
  }, [isStartingRuntime, isPullingModel]);

  useEffect(() => {
    if (
      runtimeLogs.length > 0 &&
      prevLogCountRef.current === 0 &&
      (runtimeActionMessage || runtimeActionError || managedRuntime?.running)
    ) {
      setShowRuntimeLogs(true);
    }
    prevLogCountRef.current = runtimeLogs.length;
  }, [runtimeLogs.length, runtimeActionMessage, runtimeActionError, managedRuntime?.running]);

  useEffect(() => {
    if (showRuntimeLogs && runtimeLogs.length > 0 && logOutputRef.current) {
      logOutputRef.current.scrollTop = logOutputRef.current.scrollHeight;
    }
  }, [showRuntimeLogs, runtimeLogs.length]);

  useEffect(() => {
    return () => {
      if (copiedTimeoutRef.current !== null) {
        window.clearTimeout(copiedTimeoutRef.current);
      }
    };
  }, []);

  if (!isOpen) {
    return null;
  }

  const launchCommand = buildRuntimeLaunchCommand(runtimeConfig);
  const displayRuntimeError = runtimeActionError ?? managedRuntime?.lastError ?? null;

  const handleCopyLaunchCommand = async () => {
    try {
      await navigator.clipboard.writeText(launchCommand);
      setCopiedCommand(true);
      if (copiedTimeoutRef.current !== null) {
        window.clearTimeout(copiedTimeoutRef.current);
      }
      copiedTimeoutRef.current = window.setTimeout(() => {
        setCopiedCommand(false);
        copiedTimeoutRef.current = null;
      }, 1800);
    } catch {}
  };

  const effectiveScope: MemoryScope = hasWorkspace ? memoryScope : "global";
  const projectMemories = memories?.project ?? [];
  const globalMemories = memories?.global ?? [];

  const handleAddMemory = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = memoryContent.trim();
    if (!trimmed || isSavingMemory) {
      return;
    }
    setIsSavingMemory(true);
    setMemoryError(null);
    try {
      await onSaveMemory(effectiveScope, memoryCategory, trimmed, []);
      setMemoryContent("");
    } catch (err) {
      setMemoryError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSavingMemory(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="w-full max-w-xl rounded-2xl border border-amber-200/15 bg-[#191512] shadow-2xl">
        <div className="flex items-center justify-between border-b border-amber-100/10 px-5 py-4">
          <div>
            <h2 className="text-sm font-semibold text-amber-50">Local Runtime & Security</h2>
            <p className="text-xs text-stone-400">
              100% on-device inference for Apple Silicon — remote endpoints are hard-blocked.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="rounded-lg p-1.5 text-stone-400 hover:bg-amber-100/10 hover:text-amber-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-[75vh] space-y-5 overflow-y-auto px-5 py-4">
          <div>
            <div className="mb-2 text-xs font-medium text-amber-200/90">Hardware Profiles</div>
            <div className="grid grid-cols-2 gap-2">
              {HARDWARE_PROFILES.map((profile) => {
                const isSelected = runtimeConfig.profileId === profile.id;
                return (
                  <button
                    key={profile.id}
                    type="button"
                    onClick={() => {
                      const next = createRuntimeConfigFromProfile(profile.id);
                      onChangeConfig(next, true);
                      onRefreshHealth(next.baseUrl);
                    }}
                    className={`rounded-xl border p-3 text-left transition ${
                      isSelected
                        ? "border-amber-400/60 bg-amber-500/15"
                        : "border-amber-100/10 bg-[#120f0d] hover:border-amber-200/25"
                    }`}
                  >
                    <div className="text-xs font-semibold text-amber-50">{profile.label}</div>
                    <div className="mt-0.5 text-[11px] text-stone-400">{profile.subtitle}</div>
                    <div className="mt-1.5 font-mono text-[10px] text-amber-300/80">
                      {profile.recommendedModel}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-3">
            <div className="grid grid-cols-[1fr_11rem] gap-3">
              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label htmlFor={endpointInputId} className="text-xs font-medium text-stone-300">
                    Local OpenAI-Compatible Endpoint
                  </label>
                  <button
                    type="button"
                    disabled={
                      runtimeConfig.backend === "mlx" &&
                      (runtimeDisplayState?.phase === "preparing" ||
                        !runtimeConfig.model.trim() ||
                        !runtimeConfig.baseUrl.trim())
                    }
                    onClick={() => onRefreshHealth(runtimeConfig.baseUrl)}
                    className="flex items-center gap-1 text-[11px] text-amber-300 hover:text-amber-200 disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3 w-3 ${isCheckingHealth ? "animate-spin" : ""}`} />
                    {runtimeConfig.backend === "mlx" && !runtimeDisplayState?.canRetryPreparation
                      ? "Connect & prepare model"
                      : "Test Connection"}
                  </button>
                </div>
                <input
                  id={endpointInputId}
                  type="text"
                  value={runtimeConfig.baseUrl}
                  onChange={(event) =>
                    onChangeConfig({ ...runtimeConfig, baseUrl: event.target.value })
                  }
                  className="w-full rounded-lg border border-amber-100/15 bg-[#100d0b] px-3 py-2 font-mono text-xs text-amber-50 outline-none focus:border-amber-400/60"
                />
              </div>

              <div>
                <label
                  htmlFor={backendSelectId}
                  className="mb-1 block text-xs font-medium text-stone-300"
                >
                  Runtime Backend
                </label>
                <select
                  id={backendSelectId}
                  value={runtimeConfig.backend}
                  onChange={(event) =>
                    onChangeConfig({
                      ...runtimeConfig,
                      backend: event.target.value as RuntimeBackend,
                    })
                  }
                  className="w-full rounded-lg border border-amber-100/15 bg-[#100d0b] px-2.5 py-2 text-xs text-amber-100 outline-none focus:border-amber-400/60"
                >
                  {BACKEND_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {runtimeHealth && (
              <div
                className={`text-[11px] ${
                  !runtimeHealth.connected || runtimeDisplayState?.canRetryPreparation
                    ? "text-rose-300"
                    : runtimeConfig.backend === "mlx" && runtimeDisplayState?.phase !== "ready"
                      ? "text-amber-300"
                      : "text-emerald-300"
                }`}
              >
                {runtimeHealth.connected
                  ? runtimeConfig.backend === "mlx"
                    ? `MLX server connected — ${runtimeDisplayState?.shortLabel ?? "model not prepared"}`
                    : `Connected — ${runtimeHealth.models.length} local model(s) ready`
                  : (runtimeHealth.error ?? "Not connected")}
              </div>
            )}

            <div>
              <label
                htmlFor={modelInputId}
                className="mb-1 block text-xs font-medium text-stone-300"
              >
                Model Tag
              </label>
              <div className="flex gap-2">
                <input
                  id={modelInputId}
                  type="text"
                  value={runtimeConfig.model}
                  onChange={(event) =>
                    onChangeConfig({ ...runtimeConfig, model: event.target.value })
                  }
                  className="flex-1 rounded-lg border border-amber-100/15 bg-[#100d0b] px-3 py-2 font-mono text-xs text-amber-50 outline-none focus:border-amber-400/60"
                />
                {runtimeHealth && runtimeHealth.models.length > 0 && (
                  <select
                    aria-label="Models reported by server"
                    value={runtimeConfig.model}
                    onChange={(event) => {
                      onChangeConfig({ ...runtimeConfig, model: event.target.value }, true);
                      if (runtimeConfig.backend === "mlx") onRefreshHealth(runtimeConfig.baseUrl);
                    }}
                    className="max-w-44 rounded-lg border border-amber-100/15 bg-[#100d0b] px-2 py-2 text-xs text-amber-100 outline-none"
                  >
                    <option value={runtimeConfig.model}>
                      {runtimeConfig.backend === "mlx" ? "Reported models…" : "Installed..."}
                    </option>
                    {runtimeHealth.models.map((modelId) => (
                      <option key={modelId} value={modelId}>
                        {modelId}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div>
                <label
                  htmlFor={contextWindowInputId}
                  className="mb-1 block text-xs font-medium text-stone-300"
                >
                  Context ({Math.round(runtimeConfig.contextWindow / 1024)}K)
                </label>
                <input
                  id={contextWindowInputId}
                  type="range"
                  min={8192}
                  max={131072}
                  step={8192}
                  value={runtimeConfig.contextWindow}
                  onChange={(event) =>
                    onChangeConfig({
                      ...runtimeConfig,
                      contextWindow: Number(event.target.value),
                    })
                  }
                  className="w-full accent-amber-400"
                />
              </div>

              <div>
                <label
                  htmlFor={maxTokensInputId}
                  className="mb-1 block text-xs font-medium text-stone-300"
                >
                  Max Output ({runtimeConfig.maxTokens})
                </label>
                <input
                  id={maxTokensInputId}
                  type="range"
                  min={1024}
                  max={16384}
                  step={512}
                  value={runtimeConfig.maxTokens}
                  onChange={(event) =>
                    onChangeConfig({
                      ...runtimeConfig,
                      maxTokens: Number(event.target.value),
                    })
                  }
                  className="w-full accent-amber-400"
                />
              </div>

              <div>
                <label
                  htmlFor={temperatureInputId}
                  className="mb-1 block text-xs font-medium text-stone-300"
                >
                  Temp ({runtimeConfig.temperature.toFixed(2)})
                </label>
                <input
                  id={temperatureInputId}
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={runtimeConfig.temperature}
                  onChange={(event) =>
                    onChangeConfig({
                      ...runtimeConfig,
                      temperature: Number(event.target.value),
                    })
                  }
                  className="w-full accent-amber-400"
                />
              </div>
            </div>

            <div className="space-y-2">
              <label className="flex items-center justify-between rounded-xl border border-amber-100/10 bg-[#120f0d] px-3 py-2.5">
                <div>
                  <div className="text-xs font-medium text-amber-50">
                    Fast Direct Mode (Suppress Overthinking)
                  </div>
                  <div className="text-[11px] text-stone-400">
                    Passes think=false to supported local models so responses stay snappy.
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={runtimeConfig.disableThinking}
                  onChange={(event) =>
                    onChangeConfig({
                      ...runtimeConfig,
                      disableThinking: event.target.checked,
                    })
                  }
                  className="h-4 w-4 accent-amber-400"
                />
              </label>

              <label className="flex items-center justify-between rounded-xl border border-amber-100/10 bg-[#120f0d] px-3 py-2.5">
                <div>
                  <div className="text-xs font-medium text-amber-50">Adaptive Thinking</div>
                  <div className="text-[11px] text-stone-400">
                    Plan on Turn 1, fast direct execution on follow-up tool rounds
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={runtimeConfig.adaptiveThinking}
                  onChange={(event) =>
                    onChangeConfig({
                      ...runtimeConfig,
                      adaptiveThinking: event.target.checked,
                    })
                  }
                  className="h-4 w-4 accent-amber-400"
                />
              </label>

              <label className="flex items-center justify-between rounded-xl border border-amber-100/10 bg-[#120f0d] px-3 py-2.5">
                <div>
                  <div className="text-xs font-medium text-amber-50">
                    Auto-Diagnostics After Edits
                  </div>
                  <div className="text-[11px] text-stone-400">
                    Run workspace linter/typecheck inline after file edits
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={runtimeConfig.autoDiagnostics}
                  onChange={(event) =>
                    onChangeConfig({
                      ...runtimeConfig,
                      autoDiagnostics: event.target.checked,
                    })
                  }
                  className="h-4 w-4 accent-amber-400"
                />
              </label>
            </div>
          </div>

          <div className="space-y-3 rounded-xl border border-amber-200/15 bg-[#120f0d] p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-200">
                <Terminal className="h-3.5 w-3.5" />
                Local Model Runtime Launcher
              </div>
              {installedRuntimes && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      { key: "ollama", label: "Ollama", installed: installedRuntimes.ollama },
                      { key: "mlx", label: "Pure MLX", installed: installedRuntimes.mlx },
                      {
                        key: "llamaCpp",
                        label: "llama.cpp",
                        installed: installedRuntimes.llamaCpp,
                      },
                    ] as const
                  ).map((item) => (
                    <span
                      key={item.key}
                      className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${
                        item.installed
                          ? "border-emerald-400/30 bg-emerald-500/10 text-emerald-300"
                          : "border-amber-100/10 bg-[#100d0b] text-stone-500"
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          item.installed ? "bg-emerald-400" : "bg-stone-600"
                        }`}
                      />
                      {item.label}
                    </span>
                  ))}
                </div>
              )}
            </div>

            {runtimeConfig.backend === "llama_cpp" && (
              <div>
                <label
                  htmlFor={ggufPathInputId}
                  className="mb-1 block text-xs font-medium text-stone-300"
                >
                  GGUF Model Path
                </label>
                <input
                  id={ggufPathInputId}
                  type="text"
                  value={runtimeConfig.llamaModelPath ?? ""}
                  onChange={(event) =>
                    onChangeConfig({
                      ...runtimeConfig,
                      llamaModelPath: event.target.value,
                    })
                  }
                  placeholder="/path/to/qwen3-coder-30b.gguf"
                  className="w-full rounded-lg border border-amber-100/15 bg-[#100d0b] px-3 py-2 font-mono text-xs text-amber-50 placeholder:text-stone-500 outline-none focus:border-amber-400/60"
                />
              </div>
            )}

            <div>
              <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-stone-300">
                <span>Launch Command</span>
                <button
                  type="button"
                  onClick={() => void handleCopyLaunchCommand()}
                  className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-amber-300 transition hover:bg-amber-500/10 hover:text-amber-200"
                >
                  {copiedCommand ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-300" />
                      <span className="text-emerald-300">Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      <span>Copy</span>
                    </>
                  )}
                </button>
              </div>
              <div className="overflow-x-auto rounded-lg border border-amber-100/10 bg-[#100d0b] px-3 py-2 font-mono text-[11px] text-amber-100/90">
                <code className="whitespace-nowrap">{launchCommand}</code>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {managedRuntime?.running ? (
                  <>
                    <button
                      type="button"
                      onClick={() => void onStopLocalRuntime?.()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-rose-400/35 bg-rose-500/15 px-3 py-1.5 text-xs font-medium text-rose-200 transition hover:bg-rose-500/25"
                    >
                      <Square className="h-3 w-3 fill-current" />
                      Stop Server
                    </button>
                    <span className="text-[11px] text-emerald-300">
                      Running {managedRuntime.backend ?? runtimeConfig.backend}
                      {managedRuntime.baseUrl ? ` on ${managedRuntime.baseUrl}` : ""}
                    </span>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={
                      runtimeConfig.backend === "openai_compatible" ||
                      isStartingRuntime ||
                      (runtimeConfig.backend === "mlx" &&
                        (runtimeHealth?.connected || !runtimeConfig.model.trim()))
                    }
                    onClick={() => void onStartLocalRuntime?.()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-[#16110d] transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Play className="h-3 w-3 fill-current" />
                    {isStartingRuntime ? "Starting..." : "Start Server"}
                  </button>
                )}

                {runtimeConfig.backend === "ollama" && (
                  <button
                    type="button"
                    disabled={isPullingModel}
                    onClick={() => void onPullOllamaModel?.()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-amber-200/20 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-200 transition hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Download className="h-3 w-3" />
                    {isPullingModel ? "Pulling..." : "Pull Model"}
                  </button>
                )}
              </div>

              <button
                type="button"
                onClick={() => setShowRuntimeLogs((previous) => !previous)}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-stone-400 transition hover:bg-amber-100/5 hover:text-amber-200"
              >
                {showRuntimeLogs ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                Runtime Logs{runtimeLogs.length > 0 ? ` (${runtimeLogs.length})` : ""}
              </button>
            </div>

            {runtimeActionMessage && (
              <div className="text-[11px] text-emerald-300">{runtimeActionMessage}</div>
            )}
            {runtimeDisplayState?.canRetryPreparation && (
              <div className="text-xs text-rose-300">
                {runtimeDisplayState.detail}{" "}
                <button type="button" className="underline" onClick={onRetryPreparation}>
                  Retry preparation
                </button>
              </div>
            )}
            {displayRuntimeError && (
              <div className="whitespace-pre-wrap text-[11px] text-rose-300">
                {displayRuntimeError}
              </div>
            )}

            {runtimeDisplayState &&
              (runtimeDisplayState.phase === "downloading" ||
                runtimeDisplayState.phase === "preparing" ||
                runtimeDisplayState.phase === "starting" ||
                runtimeDisplayState.phase === "model_missing") && (
                <div className="rounded-lg border border-amber-400/25 bg-amber-500/10 px-3 py-2">
                  <div className="flex items-center gap-2">
                    {runtimeDisplayState.phase === "model_missing" ? (
                      <Download className="h-3.5 w-3.5 shrink-0 text-amber-300" />
                    ) : (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-amber-300" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-amber-100">
                        <span className="truncate">{runtimeDisplayState.headline}</span>
                        {runtimeDisplayState.progressPercent !== null && (
                          <span className="shrink-0 font-mono text-[10px] text-amber-300">
                            {runtimeDisplayState.progressPercent}%
                          </span>
                        )}
                      </div>
                      <div className="truncate text-[10px] text-amber-200/75">
                        {runtimeDisplayState.detail}
                      </div>
                    </div>
                  </div>
                  {runtimeDisplayState.progressPercent !== null && (
                    <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-amber-950/80">
                      <div
                        className="h-full rounded-full bg-amber-400 transition-all duration-300"
                        style={{ width: `${runtimeDisplayState.progressPercent}%` }}
                      />
                    </div>
                  )}
                </div>
              )}

            {showRuntimeLogs && (
              <pre
                ref={logOutputRef}
                className="max-h-36 overflow-y-auto rounded-lg border border-amber-100/10 bg-[#0d0a08] p-2.5 font-mono text-[10px] leading-relaxed whitespace-pre-wrap break-words text-stone-300"
              >
                {runtimeLogs.length > 0
                  ? runtimeLogs.join("\n")
                  : "No runtime process logs yet. Start a local server or pull an Ollama model to stream output."}
              </pre>
            )}
          </div>

          <div className="space-y-3 rounded-xl border border-amber-200/15 bg-[#120f0d] p-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-200">
                <Brain className="h-3.5 w-3.5" />
                Persistent Memory
              </div>
              <span className="text-[10px] text-stone-400">
                Injected into system prompt across turns
              </span>
            </div>

            <form onSubmit={(event) => void handleAddMemory(event)} className="space-y-2">
              <div className="flex gap-2">
                <select
                  id={memoryScopeId}
                  aria-label="Memory scope"
                  value={effectiveScope}
                  onChange={(event) => setMemoryScope(event.target.value as MemoryScope)}
                  className="rounded-lg border border-amber-100/15 bg-[#100d0b] px-2 py-1.5 text-[11px] text-amber-100 outline-none focus:border-amber-400/60"
                >
                  {hasWorkspace && <option value="project">Project</option>}
                  <option value="global">Global</option>
                </select>
                <select
                  id={memoryCategoryId}
                  aria-label="Memory category"
                  value={memoryCategory}
                  onChange={(event) => setMemoryCategory(event.target.value as MemoryCategory)}
                  className="rounded-lg border border-amber-100/15 bg-[#100d0b] px-2 py-1.5 text-[11px] text-amber-100 outline-none focus:border-amber-400/60"
                >
                  {MEMORY_CATEGORIES.map((category) => (
                    <option key={category.value} value={category.value}>
                      {category.label}
                    </option>
                  ))}
                </select>
                <input
                  id={memoryContentId}
                  aria-label="Memory content"
                  type="text"
                  value={memoryContent}
                  onChange={(event) => setMemoryContent(event.target.value)}
                  placeholder="Add convention, command, or preference..."
                  className="min-w-0 flex-1 rounded-lg border border-amber-100/15 bg-[#100d0b] px-2.5 py-1.5 text-xs text-amber-50 placeholder:text-stone-500 outline-none focus:border-amber-400/60"
                />
                <button
                  type="submit"
                  disabled={!memoryContent.trim() || isSavingMemory}
                  className="flex items-center gap-1 rounded-lg bg-amber-500/20 px-2.5 py-1.5 text-[11px] font-medium text-amber-200 transition hover:bg-amber-500/30 disabled:opacity-40"
                >
                  <Plus className="h-3 w-3" />
                  Save
                </button>
              </div>
              {memoryError && <div className="text-[11px] text-rose-300">{memoryError}</div>}
            </form>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <MemoryBucket
                title="Project Memories"
                emptyMessage={
                  hasWorkspace
                    ? "No project memories saved yet."
                    : "Open a workspace folder to manage repo-specific memories."
                }
                entries={hasWorkspace ? projectMemories : []}
                onDelete={(entry) => void onDeleteMemory(entry.id, entry.scope)}
              />
              <MemoryBucket
                title="Global Preferences"
                emptyMessage="No global preferences saved yet."
                entries={globalMemories}
                onDelete={(entry) => void onDeleteMemory(entry.id, entry.scope)}
              />
            </div>
          </div>

          <div className="rounded-xl border border-emerald-400/20 bg-emerald-500/5 p-3">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-300">
              <Shield className="h-3.5 w-3.5" />
              Work-Machine Security Guardrails (Enforced in Rust)
            </div>
            <ul className="mt-1.5 list-disc space-y-1 pl-4 text-[11px] text-stone-300">
              <li>Loopback-only LLM runtime & internal browser URLs (zero cloud exfiltration).</li>
              <li>
                Workspace path jail + denylist blocking .env, .pem, .key, SSH & credential files.
              </li>
              <li>
                Destructive/exfiltration shell patterns hard-blocked; high-risk commands always
                require approval.
              </li>
              <li>Every file edit records an automatic snapshot for one-click undo.</li>
            </ul>
          </div>
        </div>

        <div className="flex justify-end border-t border-amber-100/10 px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg bg-amber-500 px-4 py-1.5 text-xs font-semibold text-[#16110d] transition hover:bg-amber-400"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}

interface MemoryBucketProps {
  title: string;
  emptyMessage: string;
  entries: MemoryEntry[];
  onDelete: (entry: MemoryEntry) => void;
}

function MemoryBucket({ title, emptyMessage, entries, onDelete }: MemoryBucketProps) {
  return (
    <div className="rounded-lg border border-amber-100/10 bg-[#100d0b] p-2.5">
      <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-stone-300">
        <span>{title}</span>
        <span className="text-[10px] text-stone-500">{entries.length}</span>
      </div>
      {entries.length === 0 ? (
        <div className="text-[11px] text-stone-500">{emptyMessage}</div>
      ) : (
        <ul className="max-h-36 space-y-1.5 overflow-y-auto pr-0.5">
          {entries.map((entry) => (
            <li
              key={entry.id}
              className="flex items-start justify-between gap-2 rounded-md border border-amber-100/5 bg-[#161311] px-2 py-1.5 text-[11px]"
            >
              <div className="min-w-0 flex-1">
                <span className="mr-1.5 rounded bg-amber-500/15 px-1 py-0.5 text-[9px] font-medium text-amber-300 uppercase">
                  {entry.category}
                </span>
                <span className="break-words text-stone-200">{entry.content}</span>
              </div>
              <button
                type="button"
                onClick={() => onDelete(entry)}
                aria-label={`Delete ${entry.scope} memory`}
                className="shrink-0 rounded p-0.5 text-stone-500 transition hover:bg-rose-500/15 hover:text-rose-300"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
