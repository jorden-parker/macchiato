import { describe, expect, it } from "vitest";
import type { ManagedRuntimeStatus, RuntimeConfig, RuntimeHealthReport } from "../types/studio";
import {
  deriveRuntimeDisplayState,
  extractProgressFromLogs,
  isModelAvailableInRuntime,
  stripAnsiCodes,
} from "./runtimeStatus";

function makeConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    profileId: "m4-pro-48gb",
    baseUrl: "http://localhost:11434/v1",
    model: "qwen3-coder:30b",
    contextWindow: 65536,
    maxTokens: 4096,
    temperature: 0.2,
    disableThinking: true,
    backend: "ollama",
    adaptiveThinking: false,
    autoDiagnostics: true,
    ...overrides,
  };
}

function makeManagedRuntime(overrides: Partial<ManagedRuntimeStatus> = {}): ManagedRuntimeStatus {
  return {
    running: false,
    backend: null,
    model: null,
    baseUrl: null,
    commandPreview: null,
    pullingModel: null,
    lastError: null,
    ...overrides,
  };
}

function makeHealth(overrides: Partial<RuntimeHealthReport> = {}): RuntimeHealthReport {
  return {
    connected: false,
    baseUrl: "http://localhost:11434/v1",
    models: [],
    error: null,
    ...overrides,
  };
}

describe("stripAnsiCodes", () => {
  it("strips ANSI CSI color and cursor codes while preserving plain text", () => {
    const input = "\u001b[32mFetching 4 files\u001b[0m: \u001b[1;34m62%\u001b[0m\u001b[2K";
    expect(stripAnsiCodes(input)).toBe("Fetching 4 files: 62%");
  });

  it("strips ANSI OSC sequences terminated by BEL or ST", () => {
    const oscBel = "\u001b]0;Downloading model\u0007Progress: 45%";
    const oscSt = "\u001b]8;;https://example.com\u001b\\link\u001b]8;;\u001b\\";
    expect(stripAnsiCodes(oscBel)).toBe("Progress: 45%");
    expect(stripAnsiCodes(oscSt)).toBe("link");
  });
});

describe("isModelAvailableInRuntime", () => {
  it("matches exact case-insensitive model names on ollama", () => {
    expect(
      isModelAvailableInRuntime("Qwen3-Coder:30B", ["llama3:8b", "qwen3-coder:30b"], "ollama"),
    ).toBe(true);
  });

  it("matches :latest fallback when selected model omits a tag on ollama", () => {
    expect(
      isModelAvailableInRuntime("qwen3-coder", ["qwen3-coder:latest", "llama3:8b"], "ollama"),
    ).toBe(true);
  });

  it("does not match :latest when selected model specifies a different tag on ollama", () => {
    expect(isModelAvailableInRuntime("qwen3-coder:30b", ["qwen3-coder:latest"], "ollama")).toBe(
      false,
    );
  });

  it("returns false on ollama when model is missing or list is empty", () => {
    expect(isModelAvailableInRuntime("qwen3-coder:30b", [], "ollama")).toBe(false);
    expect(isModelAvailableInRuntime("qwen3-coder:30b", ["llama3:8b"], "ollama")).toBe(false);
  });

  it("returns true for non-ollama backends when models exist or selected model is non-empty", () => {
    expect(isModelAvailableInRuntime("mlx-community/Qwen3-Coder-30B-4bit", [], "mlx")).toBe(true);
    expect(isModelAvailableInRuntime("", ["default-model"], "llama_cpp")).toBe(true);
    expect(isModelAvailableInRuntime("   ", [], "openai_compatible")).toBe(false);
  });
});

describe("extractProgressFromLogs", () => {
  it("extracts ollama pull percentage and strips prefixes and ANSI codes", () => {
    const logs = [
      "[system] Starting ollama pull qwen3-coder:30b",
      "[stdout] \u001b[?25lpulling manifest \u001b[0m",
      "[stdout] pulling 6a0746a1ec1a:  42% ▕████      ▏ 7.2 GB/17 GB",
    ];

    const result = extractProgressFromLogs(logs);
    expect(result.isDownloading).toBe(true);
    expect(result.progressPercent).toBe(42);
    expect(result.latestLogLine).toBe("pulling 6a0746a1ec1a:  42% ▕████      ▏ 7.2 GB/17 GB");
  });

  it("extracts Hugging Face download percentage during MLX startup", () => {
    const logs = [
      "[stderr] Loading model...",
      "[stderr] Fetching 4 files:  62%|██████▏   | 5/8 [00:12<00:07,  2.3s/it]",
    ];

    const result = extractProgressFromLogs(logs);
    expect(result.isDownloading).toBe(true);
    expect(result.progressPercent).toBe(62);
    expect(result.latestLogLine).toContain("Fetching 4 files:  62%");
  });

  it("clears downloading flag when logs end with a server-ready line", () => {
    const logs = [
      "[stderr] Fetching 4 files: 100%|██████████| 8/8 [00:20<00:00]",
      "[stdout] Starting httpd on port 8080...",
      "[stdout] Uvicorn running on http://127.0.0.1:8080 (Press CTRL+C to quit)",
    ];

    const result = extractProgressFromLogs(logs);
    expect(result.isDownloading).toBe(false);
    expect(result.progressPercent).toBe(100);
    expect(result.latestLogLine).toBe(
      "Uvicorn running on http://127.0.0.1:8080 (Press CTRL+C to quit)",
    );
  });

  it("clamps extracted percentage to 0..100 and truncates long log lines to 160 chars", () => {
    const veryLongText = `Downloading weights ${"x".repeat(200)} 145%`;
    const result = extractProgressFromLogs([`[stdout] ${veryLongText}`]);

    expect(result.isDownloading).toBe(true);
    expect(result.progressPercent).toBe(100);
    expect(result.latestLogLine?.length).toBe(160);
    expect(result.latestLogLine?.endsWith("...")).toBe(true);
  });

  it("inspects only the last 12 lines and checks downloading only within the last 6 lines", () => {
    const olderDownloadLogs = [
      "[stdout] Downloading weights: 50%",
      ...Array.from({ length: 7 }, (_, i) => `[stdout] Warmup step ${i + 1}`),
    ];

    const result = extractProgressFromLogs(olderDownloadLogs);
    expect(result.isDownloading).toBe(false);
    expect(result.progressPercent).toBe(50);
    expect(result.latestLogLine).toBe("Warmup step 7");
  });
});

describe("deriveRuntimeDisplayState", () => {
  it("never treats MLX model discovery as proof of inference readiness", () => {
    const params = {
      runtimeConfig: makeConfig({ backend: "mlx" }),
      runtimeHealth: makeHealth({ connected: true, models: ["qwen3-coder:30b"] }),
      managedRuntime: null,
      runtimeLogs: ["[stderr] Reconstructing file: 41%", "[stdout] GET /v1/models 200"],
      isCheckingHealth: false,
      isStartingRuntime: false,
      isPullingModel: false,
      runtimeActionError: null,
    };
    expect(deriveRuntimeDisplayState(params).phase).toBe("connected");
    expect(
      deriveRuntimeDisplayState({ ...params, mlxPreparation: { phase: "preparing" } }),
    ).toMatchObject({
      phase: "preparing",
      progressPercent: 41,
      detail: "Reconstructing file: 41%",
    });
    expect(
      deriveRuntimeDisplayState({
        ...params,
        mlxPreparation: { phase: "failed", error: "disk full" },
      }),
    ).toMatchObject({ phase: "error", canRetryPreparation: true, detail: "disk full" });
    expect(deriveRuntimeDisplayState({ ...params, mlxPreparation: { phase: "ready" } }).phase).toBe(
      "ready",
    );
  });
  it("returns downloading phase when pulling a model via Ollama", () => {
    const state = deriveRuntimeDisplayState({
      runtimeConfig: makeConfig({ model: "qwen3-coder:30b" }),
      runtimeHealth: makeHealth({ connected: true, models: [] }),
      managedRuntime: makeManagedRuntime({ pullingModel: "qwen3-coder:30b" }),
      runtimeLogs: ["[stdout] pulling 6a0746a1: 58%"],
      isCheckingHealth: false,
      isStartingRuntime: false,
      isPullingModel: true,
      runtimeActionError: null,
    });

    expect(state).toEqual({
      phase: "downloading",
      shortLabel: "Downloading 58%",
      headline: "Downloading qwen3-coder:30b...",
      detail: "pulling 6a0746a1: 58%",
      progressPercent: 58,
      latestLogLine: "pulling 6a0746a1: 58%",
      canQuickStart: false,
      canQuickPull: false,
      showBanner: true,
    });
  });

  it("returns downloading phase during MLX startup when logs show Hugging Face downloads", () => {
    const state = deriveRuntimeDisplayState({
      runtimeConfig: makeConfig({
        backend: "mlx",
        baseUrl: "http://localhost:8080/v1",
        model: "mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit",
      }),
      runtimeHealth: makeHealth({ connected: false }),
      managedRuntime: makeManagedRuntime({ running: true, backend: "mlx" }),
      runtimeLogs: ["[stderr] Fetching 4 files: 62%"],
      isCheckingHealth: false,
      isStartingRuntime: false,
      isPullingModel: false,
      runtimeActionError: null,
    });

    expect(state.phase).toBe("downloading");
    expect(state.shortLabel).toBe("Downloading 62%");
    expect(state.headline).toBe("Downloading mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit...");
    expect(state.detail).toBe("Fetching 4 files: 62%");
    expect(state.progressPercent).toBe(62);
    expect(state.showBanner).toBe(true);
  });

  it("returns starting phase when managed runtime is starting without download logs", () => {
    const state = deriveRuntimeDisplayState({
      runtimeConfig: makeConfig({ backend: "llama_cpp" }),
      runtimeHealth: makeHealth({ connected: false }),
      managedRuntime: makeManagedRuntime({ running: true, backend: "llama_cpp" }),
      runtimeLogs: ["[stdout] llama_model_load: loading tensors..."],
      isCheckingHealth: false,
      isStartingRuntime: true,
      isPullingModel: false,
      runtimeActionError: null,
    });

    expect(state.phase).toBe("starting");
    expect(state.shortLabel).toBe("Starting...");
    expect(state.headline).toBe("Starting local model server...");
    expect(state.detail).toBe("llama_model_load: loading tensors...");
    expect(state.progressPercent).toBeNull();
    expect(state.canQuickStart).toBe(false);
    expect(state.showBanner).toBe(true);
  });

  it("returns model_missing phase when connected to Ollama but selected model is not pulled", () => {
    const state = deriveRuntimeDisplayState({
      runtimeConfig: makeConfig({ backend: "ollama", model: "qwen3-coder:30b" }),
      runtimeHealth: makeHealth({ connected: true, models: ["qwen2.5-coder:7b"] }),
      managedRuntime: makeManagedRuntime({ running: true }),
      runtimeLogs: [],
      isCheckingHealth: false,
      isStartingRuntime: false,
      isPullingModel: false,
      runtimeActionError: null,
    });

    expect(state.phase).toBe("model_missing");
    expect(state.shortLabel).toBe("Model not pulled");
    expect(state.headline).toBe("Ollama is running, but 'qwen3-coder:30b' isn't installed yet.");
    expect(state.canQuickPull).toBe(true);
    expect(state.canQuickStart).toBe(false);
    expect(state.showBanner).toBe(true);
  });

  it("returns ready phase when connected and model is available", () => {
    const state = deriveRuntimeDisplayState({
      runtimeConfig: makeConfig({
        backend: "ollama",
        model: "qwen3-coder:30b",
        baseUrl: "http://localhost:11434/v1",
      }),
      runtimeHealth: makeHealth({ connected: true, models: ["qwen3-coder:30b"] }),
      managedRuntime: makeManagedRuntime({ running: true }),
      runtimeLogs: [],
      isCheckingHealth: false,
      isStartingRuntime: false,
      isPullingModel: false,
      runtimeActionError: null,
    });

    expect(state).toEqual({
      phase: "ready",
      shortLabel: "Ready",
      headline: "Connected to qwen3-coder:30b",
      detail: "http://localhost:11434/v1",
      progressPercent: null,
      latestLogLine: null,
      canQuickStart: false,
      canQuickPull: false,
      showBanner: false,
    });
  });

  it("returns error phase when action or managed runtime error is present", () => {
    const state = deriveRuntimeDisplayState({
      runtimeConfig: makeConfig({ backend: "ollama" }),
      runtimeHealth: makeHealth({ connected: false }),
      managedRuntime: makeManagedRuntime({ running: false, lastError: "Port 11434 in use" }),
      runtimeLogs: [],
      isCheckingHealth: false,
      isStartingRuntime: false,
      isPullingModel: false,
      runtimeActionError: null,
    });

    expect(state.phase).toBe("error");
    expect(state.shortLabel).toBe("Error");
    expect(state.headline).toBe("Local runtime failed to start");
    expect(state.detail).toBe("Port 11434 in use");
    expect(state.canQuickStart).toBe(true);
    expect(state.canQuickPull).toBe(false);
    expect(state.showBanner).toBe(true);
  });

  it("returns disconnected phase with Checking... or Offline label and disables quick start for openai_compatible", () => {
    const checkingState = deriveRuntimeDisplayState({
      runtimeConfig: makeConfig({ backend: "ollama" }),
      runtimeHealth: null,
      managedRuntime: null,
      runtimeLogs: [],
      isCheckingHealth: true,
      isStartingRuntime: false,
      isPullingModel: false,
      runtimeActionError: null,
    });

    expect(checkingState.phase).toBe("disconnected");
    expect(checkingState.shortLabel).toBe("Checking...");
    expect(checkingState.canQuickStart).toBe(true);
    expect(checkingState.showBanner).toBe(true);

    const openAiCompatState = deriveRuntimeDisplayState({
      runtimeConfig: makeConfig({ backend: "openai_compatible" }),
      runtimeHealth: makeHealth({ connected: false, error: "Connection refused" }),
      managedRuntime: null,
      runtimeLogs: [],
      isCheckingHealth: false,
      isStartingRuntime: false,
      isPullingModel: false,
      runtimeActionError: null,
    });

    expect(openAiCompatState.phase).toBe("disconnected");
    expect(openAiCompatState.shortLabel).toBe("Offline");
    expect(openAiCompatState.detail).toBe("Connection refused");
    expect(openAiCompatState.canQuickStart).toBe(false);
    expect(openAiCompatState.showBanner).toBe(true);
  });
});
