import type {
  ManagedRuntimeStatus,
  RuntimeBackend,
  RuntimeConfig,
  RuntimeHealthReport,
} from "../types/studio";

export type RuntimeDisplayPhase =
  | "ready"
  | "connected"
  | "preparing"
  | "downloading"
  | "starting"
  | "model_missing"
  | "error"
  | "disconnected";

export type MlxPreparation = { phase: "preparing" | "ready" } | { phase: "failed"; error: string };

export interface RuntimeDisplayState {
  phase: RuntimeDisplayPhase;
  shortLabel: string;
  headline: string;
  detail: string;
  progressPercent: number | null;
  latestLogLine: string | null;
  canQuickStart: boolean;
  canQuickPull: boolean;
  canRetryPreparation?: boolean;
  showBanner: boolean;
}

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

const ANSI_OSC_PATTERN = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, "g");
const ANSI_CSI_PATTERN = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, "g");
const ANSI_SINGLE_PATTERN = new RegExp(`${ESC}(?:[()][AB012]|[@-Z\\\\-_])`, "g");

const LOG_PREFIX_PATTERN = /^\[(?:stdout|stderr|system)\]\s*/i;
const DOWNLOAD_ACTIVITY_PATTERN =
  /pulling|downloading|fetching|reconstruct|verifying sha256|writing manifest|download/i;
const SERVER_READY_PATTERN = /starting httpd|listening on|uvicorn running|serving on/i;
const PERCENT_PATTERN = /(\d{1,3})%/;
const MAX_LOG_LINE_LENGTH = 160;

export function stripAnsiCodes(text: string): string {
  return text
    .replace(ANSI_OSC_PATTERN, "")
    .replace(ANSI_CSI_PATTERN, "")
    .replace(ANSI_SINGLE_PATTERN, "");
}

function cleanLogLine(rawLine: string): string {
  const withoutAnsi = stripAnsiCodes(rawLine);
  const withoutPrefix = withoutAnsi.replace(LOG_PREFIX_PATTERN, "");
  const segments = withoutPrefix
    .split("\r")
    .map((segment) => segment.replace(LOG_PREFIX_PATTERN, "").trim())
    .filter((segment) => segment.length > 0);
  return segments.length > 0 ? segments[segments.length - 1] : "";
}

export function mlxProgressLog(rawLine: string): string | null {
  const line = cleanLogLine(rawLine);
  return DOWNLOAD_ACTIVITY_PATTERN.test(line) || /\.safetensors.*\d%/i.test(line) ? line : null;
}

function truncateLogLine(line: string): string {
  if (line.length <= MAX_LOG_LINE_LENGTH) {
    return line;
  }
  return `${line.slice(0, MAX_LOG_LINE_LENGTH - 3)}...`;
}

export function isModelAvailableInRuntime(
  selectedModel: string,
  availableModels: string[],
  backend: RuntimeBackend,
): boolean {
  if (backend !== "ollama") {
    return availableModels.length > 0 || selectedModel.trim().length > 0;
  }

  const normalized = selectedModel.trim().toLowerCase();
  if (!normalized || availableModels.length === 0) {
    return false;
  }

  const hasExplicitTag = normalized.includes(":");

  return availableModels.some((model) => {
    const candidate = model.trim().toLowerCase();
    if (!candidate) {
      return false;
    }
    if (candidate === normalized) {
      return true;
    }
    if (!hasExplicitTag && candidate === `${normalized}:latest`) {
      return true;
    }
    if (candidate.endsWith(":latest") && candidate.slice(0, -":latest".length) === normalized) {
      return true;
    }
    return false;
  });
}

export function extractProgressFromLogs(logs: string[]): {
  isDownloading: boolean;
  progressPercent: number | null;
  latestLogLine: string | null;
} {
  const recentLines = logs
    .slice(-12)
    .map(cleanLogLine)
    .filter((line) => line.length > 0);

  if (recentLines.length === 0) {
    return {
      isDownloading: false,
      progressPercent: null,
      latestLogLine: null,
    };
  }

  const latestRaw = recentLines[recentLines.length - 1];
  const latestLogLine = truncateLogLine(latestRaw);

  const lastSixLines = recentLines.slice(-6);
  let lastDownloadIndex = -1;
  let lastServerReadyIndex = -1;

  for (let i = 0; i < lastSixLines.length; i += 1) {
    const line = lastSixLines[i];
    if (DOWNLOAD_ACTIVITY_PATTERN.test(line)) {
      lastDownloadIndex = i;
    }
    if (SERVER_READY_PATTERN.test(line)) {
      lastServerReadyIndex = i;
    }
  }

  const endsWithServerReady = SERVER_READY_PATTERN.test(latestRaw);
  const isDownloading =
    lastDownloadIndex !== -1 && !endsWithServerReady && lastDownloadIndex > lastServerReadyIndex;

  let progressPercent: number | null = null;
  for (let i = recentLines.length - 1; i >= 0; i -= 1) {
    const match = recentLines[i].match(PERCENT_PATTERN);
    if (match) {
      const parsed = Number.parseInt(match[1], 10);
      if (!Number.isNaN(parsed)) {
        progressPercent = Math.min(100, Math.max(0, parsed));
        break;
      }
    }
  }

  return {
    isDownloading,
    progressPercent,
    latestLogLine,
  };
}

export function deriveRuntimeDisplayState(params: {
  mlxPreparation?: MlxPreparation | null;
  runtimeConfig: RuntimeConfig;
  runtimeHealth: RuntimeHealthReport | null;
  managedRuntime: ManagedRuntimeStatus | null;
  runtimeLogs: string[];
  isCheckingHealth: boolean;
  isStartingRuntime: boolean;
  isPullingModel: boolean;
  runtimeActionError: string | null;
}): RuntimeDisplayState {
  const {
    runtimeConfig,
    runtimeHealth,
    managedRuntime,
    runtimeLogs,
    isCheckingHealth,
    isStartingRuntime,
    isPullingModel,
    runtimeActionError,
  } = params;

  const { isDownloading, progressPercent, latestLogLine } = extractProgressFromLogs(runtimeLogs);

  if (isPullingModel || managedRuntime?.pullingModel) {
    const targetModel = managedRuntime?.pullingModel?.trim() || runtimeConfig.model;
    return {
      phase: "downloading",
      shortLabel: progressPercent !== null ? `Downloading ${progressPercent}%` : "Downloading",
      headline: `Downloading ${targetModel}...`,
      detail: latestLogLine || "Pulling model weights via Ollama...",
      progressPercent,
      latestLogLine,
      canQuickStart: false,
      canQuickPull: false,
      showBanner: true,
    };
  }

  if (isStartingRuntime || (Boolean(managedRuntime?.running) && !runtimeHealth?.connected)) {
    if (isDownloading) {
      return {
        phase: "downloading",
        shortLabel: progressPercent !== null ? `Downloading ${progressPercent}%` : "Downloading",
        headline: `Downloading ${runtimeConfig.model}...`,
        detail: latestLogLine || "First launch downloads model weights before the server binds...",
        progressPercent,
        latestLogLine,
        canQuickStart: false,
        canQuickPull: false,
        showBanner: true,
      };
    }

    return {
      phase: "starting",
      shortLabel: "Starting...",
      headline: "Starting local model server...",
      detail:
        latestLogLine ||
        "Loading model into unified memory. Macchiato will connect automatically once ready.",
      progressPercent: null,
      latestLogLine,
      canQuickStart: false,
      canQuickPull: false,
      showBanner: true,
    };
  }

  if (runtimeHealth?.connected) {
    const preparation = params.mlxPreparation;
    if (runtimeConfig.backend === "mlx" && preparation?.phase !== "ready") {
      const progressLine = runtimeLogs.slice(-12).map(mlxProgressLog).reverse().find(Boolean);
      const modelProgress = progressLine ? extractProgressFromLogs([progressLine]) : null;
      const failed = preparation?.phase === "failed";
      const preparing = preparation?.phase === "preparing";
      return {
        phase: failed ? "error" : preparing ? "preparing" : "connected",
        shortLabel: failed
          ? "Preparation failed"
          : preparing
            ? "Preparing model"
            : "Server connected",
        headline: failed
          ? `Could not prepare ${runtimeConfig.model}`
          : preparing
            ? `Preparing ${runtimeConfig.model} for chat…`
            : "MLX server connected",
        detail: failed
          ? preparation.error
          : preparing
            ? modelProgress?.latestLogLine ||
              "Loading the model and checking inference. The first run may download weights."
            : "Choose Connect & prepare model in Settings to enable chat.",
        latestLogLine,
        progressPercent: preparing ? (modelProgress?.progressPercent ?? null) : null,
        canQuickStart: false,
        canQuickPull: false,
        canRetryPreparation: failed,
        showBanner: true,
      };
    }
    if (
      runtimeConfig.backend === "ollama" &&
      !isModelAvailableInRuntime(runtimeConfig.model, runtimeHealth.models, "ollama")
    ) {
      return {
        phase: "model_missing",
        shortLabel: "Model not pulled",
        headline: `Ollama is running, but '${runtimeConfig.model}' isn't installed yet.`,
        detail:
          "Click Pull Model to download it directly in Macchiato, or select an installed model in Settings.",
        progressPercent: null,
        latestLogLine,
        canQuickStart: false,
        canQuickPull: true,
        showBanner: true,
      };
    }

    return {
      phase: "ready",
      shortLabel: "Ready",
      headline: `Connected to ${runtimeConfig.model}`,
      detail: runtimeConfig.baseUrl,
      progressPercent: null,
      latestLogLine,
      canQuickStart: false,
      canQuickPull: false,
      showBanner: false,
    };
  }

  const errorMessage = runtimeActionError || managedRuntime?.lastError || null;
  if (errorMessage) {
    return {
      phase: "error",
      shortLabel: "Error",
      headline: "Local runtime failed to start",
      detail: errorMessage || "Check runtime logs in Settings.",
      progressPercent: null,
      latestLogLine,
      canQuickStart: runtimeConfig.backend !== "openai_compatible",
      canQuickPull: false,
      showBanner: true,
    };
  }

  return {
    phase: "disconnected",
    shortLabel: isCheckingHealth ? "Checking..." : "Offline",
    headline: "Local model server is not running",
    detail: runtimeHealth?.error || "Start your local server to begin coding on-device.",
    progressPercent: null,
    latestLogLine,
    canQuickStart: runtimeConfig.backend !== "openai_compatible",
    canQuickPull: false,
    showBanner: true,
  };
}
