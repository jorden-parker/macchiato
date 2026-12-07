import type { HardwareProfile, RuntimeBackend, RuntimeConfig } from "../types/studio";

const VALID_BACKENDS: ReadonlySet<RuntimeBackend> = new Set([
  "ollama",
  "mlx",
  "llama_cpp",
  "openai_compatible",
]);

export const HARDWARE_PROFILES: HardwareProfile[] = [
  {
    id: "m4-pro-48gb",
    label: "M4 Pro (48GB) — Work",
    subtitle: "30B MoE coding model with 64K context via Ollama MLX",
    baseUrl: "http://localhost:11434/v1",
    recommendedModel: "qwen3-coder:30b",
    contextWindow: 65536,
    maxTokens: 4096,
    temperature: 0.2,
    disableThinking: true,
    backend: "ollama",
    adaptiveThinking: false,
    autoDiagnostics: true,
  },
  {
    id: "m1-16gb",
    label: "M1 (16GB) — Personal",
    subtitle: "Fast 7B–8B local coding model with 16K context via Ollama",
    baseUrl: "http://localhost:11434/v1",
    recommendedModel: "qwen2.5-coder:7b",
    contextWindow: 16384,
    maxTokens: 2048,
    temperature: 0.2,
    disableThinking: true,
    backend: "ollama",
    adaptiveThinking: false,
    autoDiagnostics: true,
  },
  {
    id: "mlx-local-server",
    label: "Pure MLX Server",
    subtitle: "Direct mlx_lm.server OpenAI endpoint for peak Apple Silicon tok/s",
    baseUrl: "http://localhost:8080/v1",
    recommendedModel: "mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit",
    contextWindow: 65536,
    maxTokens: 4096,
    temperature: 0.2,
    disableThinking: true,
    backend: "mlx",
    adaptiveThinking: false,
    autoDiagnostics: true,
  },
  {
    id: "llama-cpp-server",
    label: "llama.cpp Server",
    subtitle: "Direct llama-server endpoint for custom GGUF quants",
    baseUrl: "http://localhost:8080/v1",
    recommendedModel: "qwen3-coder-30b",
    contextWindow: 32768,
    maxTokens: 4096,
    temperature: 0.2,
    disableThinking: true,
    backend: "llama_cpp",
    adaptiveThinking: false,
    autoDiagnostics: true,
  },
];

function isLocalhostUrl(url: string): boolean {
  return url.includes("localhost") || url.includes("127.0.0.1") || url.includes("[::1]");
}

export function inferBackendFromConfig(profileId: string, baseUrl: string): RuntimeBackend {
  const normalizedProfile = profileId.trim().toLowerCase();
  const normalizedUrl = baseUrl.trim().toLowerCase();

  if (normalizedUrl.includes(":11434") || normalizedUrl.includes("ollama")) {
    return "ollama";
  }
  if (normalizedUrl.includes("llama")) {
    return "llama_cpp";
  }
  if (normalizedUrl.includes("mlx")) {
    return "mlx";
  }

  const matched = HARDWARE_PROFILES.find(
    (profile) => profile.id.toLowerCase() === normalizedProfile,
  );
  if (matched) {
    if (!normalizedUrl || normalizedUrl === matched.baseUrl.toLowerCase()) {
      return matched.backend;
    }
    if (matched.backend !== "ollama" && isLocalhostUrl(normalizedUrl)) {
      return matched.backend;
    }
  }

  if (normalizedProfile.includes("mlx") && (!normalizedUrl || isLocalhostUrl(normalizedUrl))) {
    return "mlx";
  }
  if (normalizedProfile.includes("llama") && (!normalizedUrl || isLocalhostUrl(normalizedUrl))) {
    return "llama_cpp";
  }

  return "openai_compatible";
}

export function createRuntimeConfigFromProfile(profileId: string): RuntimeConfig {
  const matched =
    HARDWARE_PROFILES.find((profile) => profile.id === profileId) ?? HARDWARE_PROFILES[0];
  return {
    profileId: matched.id,
    baseUrl: matched.baseUrl,
    model: matched.recommendedModel,
    contextWindow: matched.contextWindow,
    maxTokens: matched.maxTokens,
    temperature: matched.temperature,
    disableThinking: matched.disableThinking,
    backend: matched.backend,
    adaptiveThinking: matched.adaptiveThinking,
    autoDiagnostics: matched.autoDiagnostics,
  };
}

export function normalizeRuntimeConfig(
  raw: Partial<RuntimeConfig> | null | undefined,
): RuntimeConfig {
  const requestedProfileId =
    typeof raw?.profileId === "string" && raw.profileId.trim().length > 0
      ? raw.profileId.trim()
      : HARDWARE_PROFILES[0].id;
  const baseDefaults = createRuntimeConfigFromProfile(requestedProfileId);

  if (!raw) {
    return baseDefaults;
  }

  const baseUrl =
    typeof raw.baseUrl === "string" && raw.baseUrl.trim().length > 0
      ? raw.baseUrl.trim()
      : baseDefaults.baseUrl;

  const model =
    typeof raw.model === "string" && raw.model.trim().length > 0
      ? raw.model.trim()
      : baseDefaults.model;

  const contextWindow =
    typeof raw.contextWindow === "number" &&
    Number.isFinite(raw.contextWindow) &&
    raw.contextWindow > 0
      ? raw.contextWindow
      : baseDefaults.contextWindow;

  const maxTokens =
    typeof raw.maxTokens === "number" && Number.isFinite(raw.maxTokens) && raw.maxTokens > 0
      ? raw.maxTokens
      : baseDefaults.maxTokens;

  const temperature =
    typeof raw.temperature === "number" && Number.isFinite(raw.temperature) && raw.temperature >= 0
      ? raw.temperature
      : baseDefaults.temperature;

  const disableThinking =
    typeof raw.disableThinking === "boolean" ? raw.disableThinking : baseDefaults.disableThinking;

  const adaptiveThinking =
    typeof raw.adaptiveThinking === "boolean"
      ? raw.adaptiveThinking
      : baseDefaults.adaptiveThinking;

  const autoDiagnostics =
    typeof raw.autoDiagnostics === "boolean" ? raw.autoDiagnostics : baseDefaults.autoDiagnostics;

  const backend =
    raw.backend && VALID_BACKENDS.has(raw.backend)
      ? raw.backend
      : inferBackendFromConfig(requestedProfileId, baseUrl);

  const llamaModelPath =
    typeof raw.llamaModelPath === "string" && raw.llamaModelPath.trim().length > 0
      ? raw.llamaModelPath.trim()
      : undefined;

  return {
    profileId: baseDefaults.profileId,
    baseUrl,
    model,
    contextWindow,
    maxTokens,
    temperature,
    disableThinking,
    backend,
    adaptiveThinking,
    autoDiagnostics,
    ...(llamaModelPath ? { llamaModelPath } : {}),
  };
}

export function extractPortFromBaseUrl(baseUrl: string, backend: RuntimeBackend): number {
  const defaultPort = backend === "ollama" ? 11434 : 8080;

  try {
    const parsed = new URL(baseUrl.trim());
    if (parsed.port) {
      const port = Number(parsed.port);
      if (Number.isInteger(port) && port >= 1024 && port <= 65535) {
        return port;
      }
    }
  } catch {
    return defaultPort;
  }

  return defaultPort;
}

export function buildRuntimeLaunchCommand(config: RuntimeConfig): string {
  const port = extractPortFromBaseUrl(config.baseUrl, config.backend);

  switch (config.backend) {
    case "ollama":
      return `OLLAMA_HOST=127.0.0.1:${port} OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=q8_0 ollama serve`;
    case "mlx":
      return `mlx_lm.server --model ${config.model} --host 127.0.0.1 --port ${port}`;
    case "llama_cpp": {
      const modelPath = config.llamaModelPath?.trim() || "/path/to/model.gguf";
      return `llama-server -m ${modelPath} --host 127.0.0.1 --port ${port} -c ${config.contextWindow} --cache-reuse 256`;
    }
    case "openai_compatible":
      return `# Start your local OpenAI-compatible server on ${config.baseUrl}`;
  }
}
