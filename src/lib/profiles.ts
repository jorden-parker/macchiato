import type { HardwareProfile, RuntimeConfig } from "../types/studio";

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
  },
];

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
  };
}
