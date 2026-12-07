import { describe, expect, it } from "vitest";
import {
  buildRuntimeLaunchCommand,
  createRuntimeConfigFromProfile,
  extractPortFromBaseUrl,
  HARDWARE_PROFILES,
  inferBackendFromConfig,
  normalizeRuntimeConfig,
} from "./profiles";

describe("HARDWARE_PROFILES", () => {
  it("includes M4 Pro (48GB) work, M1 (16GB) personal, Pure MLX, and llama.cpp profiles with backends", () => {
    const profileIds = HARDWARE_PROFILES.map((profile) => profile.id);

    expect(profileIds).toContain("m4-pro-48gb");
    expect(profileIds).toContain("m1-16gb");
    expect(profileIds).toContain("mlx-local-server");
    expect(profileIds).toContain("llama-cpp-server");

    const m4Profile = HARDWARE_PROFILES.find((profile) => profile.id === "m4-pro-48gb");
    const m1Profile = HARDWARE_PROFILES.find((profile) => profile.id === "m1-16gb");
    const mlxProfile = HARDWARE_PROFILES.find((profile) => profile.id === "mlx-local-server");
    const llamaCppProfile = HARDWARE_PROFILES.find((profile) => profile.id === "llama-cpp-server");

    expect(m4Profile?.label).toContain("M4 Pro (48GB)");
    expect(m4Profile?.subtitle).toContain("32K context");
    expect(m4Profile?.recommendedModel).toBe("qwen3-coder:30b");
    expect(m4Profile?.contextWindow).toBe(32768);
    expect(m4Profile?.backend).toBe("ollama");
    expect(m4Profile?.adaptiveThinking).toBe(false);
    expect(m4Profile?.autoDiagnostics).toBe(true);

    expect(m1Profile?.label).toContain("M1 (16GB)");
    expect(m1Profile?.recommendedModel).toBe("qwen2.5-coder:7b");
    expect(m1Profile?.contextWindow).toBe(16384);
    expect(m1Profile?.backend).toBe("ollama");
    expect(m1Profile?.adaptiveThinking).toBe(false);
    expect(m1Profile?.autoDiagnostics).toBe(true);

    expect(mlxProfile?.label).toContain("Pure MLX");
    expect(mlxProfile?.recommendedModel).toBe("mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit");
    expect(mlxProfile?.contextWindow).toBe(32768);
    expect(mlxProfile?.backend).toBe("mlx");
    expect(mlxProfile?.adaptiveThinking).toBe(false);
    expect(mlxProfile?.autoDiagnostics).toBe(true);

    expect(llamaCppProfile?.label).toContain("llama.cpp");
    expect(llamaCppProfile?.recommendedModel).toBe("qwen3-coder-30b");
    expect(llamaCppProfile?.backend).toBe("llama_cpp");
    expect(llamaCppProfile?.adaptiveThinking).toBe(false);
    expect(llamaCppProfile?.autoDiagnostics).toBe(true);
  });

  it("uses localhost for every default profile baseUrl", () => {
    expect(HARDWARE_PROFILES.length).toBeGreaterThan(0);

    for (const profile of HARDWARE_PROFILES) {
      const parsedUrl = new URL(profile.baseUrl);
      expect(parsedUrl.hostname).toBe("localhost");
      expect(parsedUrl.protocol).toBe("http:");
    }
  });
});

describe("createRuntimeConfigFromProfile", () => {
  it("returns the matching runtime configuration for each known profile ID", () => {
    for (const profile of HARDWARE_PROFILES) {
      const config = createRuntimeConfigFromProfile(profile.id);

      expect(config).toEqual({
        profileId: profile.id,
        baseUrl: profile.baseUrl,
        model: profile.recommendedModel,
        contextWindow: profile.contextWindow,
        maxTokens: profile.maxTokens,
        temperature: profile.temperature,
        disableThinking: profile.disableThinking,
        backend: profile.backend,
        adaptiveThinking: profile.adaptiveThinking,
        autoDiagnostics: profile.autoDiagnostics,
      });
    }
  });

  it("falls back to the first hardware profile when given an unknown profile ID", () => {
    const defaultProfile = HARDWARE_PROFILES[0];
    const fallbackConfig = createRuntimeConfigFromProfile("non-existent-profile");

    expect(fallbackConfig).toEqual({
      profileId: defaultProfile.id,
      baseUrl: defaultProfile.baseUrl,
      model: defaultProfile.recommendedModel,
      contextWindow: defaultProfile.contextWindow,
      maxTokens: defaultProfile.maxTokens,
      temperature: defaultProfile.temperature,
      disableThinking: defaultProfile.disableThinking,
      backend: defaultProfile.backend,
      adaptiveThinking: defaultProfile.adaptiveThinking,
      autoDiagnostics: defaultProfile.autoDiagnostics,
    });
  });
});

describe("inferBackendFromConfig", () => {
  it("infers ollama from port 11434 or ollama URLs", () => {
    expect(inferBackendFromConfig("m4-pro-48gb", "http://localhost:11434/v1")).toBe("ollama");
    expect(inferBackendFromConfig("custom", "http://127.0.0.1:11434/v1")).toBe("ollama");
    expect(inferBackendFromConfig("custom", "http://ollama.local/v1")).toBe("ollama");
  });

  it("infers mlx and llama_cpp from profile IDs or URL hints", () => {
    expect(inferBackendFromConfig("mlx-local-server", "http://localhost:8080/v1")).toBe("mlx");
    expect(inferBackendFromConfig("llama-cpp-server", "http://localhost:8080/v1")).toBe(
      "llama_cpp",
    );
    expect(inferBackendFromConfig("custom", "http://localhost:8080/mlx/v1")).toBe("mlx");
    expect(inferBackendFromConfig("custom", "http://localhost:8080/llama-server/v1")).toBe(
      "llama_cpp",
    );
  });

  it("falls back to openai_compatible for custom or remote endpoints", () => {
    expect(inferBackendFromConfig("m4-pro-48gb", "https://api.openai.com/v1")).toBe(
      "openai_compatible",
    );
    expect(inferBackendFromConfig("custom", "http://localhost:1234/v1")).toBe("openai_compatible");
  });
});

describe("normalizeRuntimeConfig", () => {
  it("returns default profile config when given null or undefined", () => {
    const expected = createRuntimeConfigFromProfile("m4-pro-48gb");
    expect(normalizeRuntimeConfig(null)).toEqual(expected);
    expect(normalizeRuntimeConfig(undefined)).toEqual(expected);
  });

  it("migrates partial legacy configs without losing user overrides", () => {
    const migrated = normalizeRuntimeConfig({
      profileId: "mlx-local-server",
      baseUrl: "http://localhost:8080/v1",
      model: "custom-mlx-model",
      contextWindow: 32768,
      temperature: 0.1,
    });

    expect(migrated).toEqual({
      profileId: "mlx-local-server",
      baseUrl: "http://localhost:8080/v1",
      model: "custom-mlx-model",
      contextWindow: 32768,
      maxTokens: 4096,
      temperature: 0.1,
      disableThinking: true,
      backend: "mlx",
      adaptiveThinking: false,
      autoDiagnostics: true,
    });
  });

  it("preserves explicit valid fields including backend, adaptiveThinking, and autoDiagnostics", () => {
    const migrated = normalizeRuntimeConfig({
      profileId: "m1-16gb",
      baseUrl: "http://localhost:1234/v1",
      model: "lmstudio-model",
      contextWindow: 8192,
      maxTokens: 1024,
      temperature: 0,
      disableThinking: false,
      backend: "openai_compatible",
      adaptiveThinking: true,
      autoDiagnostics: false,
    });

    expect(migrated).toEqual({
      profileId: "m1-16gb",
      baseUrl: "http://localhost:1234/v1",
      model: "lmstudio-model",
      contextWindow: 8192,
      maxTokens: 1024,
      temperature: 0,
      disableThinking: false,
      backend: "openai_compatible",
      adaptiveThinking: true,
      autoDiagnostics: false,
    });
  });

  it("recovers from invalid numeric values and unknown profile IDs", () => {
    const migrated = normalizeRuntimeConfig({
      profileId: "removed-legacy-profile",
      baseUrl: "   ",
      model: "",
      contextWindow: -100,
      maxTokens: Number.NaN,
      temperature: -1,
    });

    expect(migrated).toEqual(createRuntimeConfigFromProfile("m4-pro-48gb"));
  });

  it("preserves trimmed llamaModelPath and drops empty or whitespace values", () => {
    const withPath = normalizeRuntimeConfig({
      profileId: "llama-cpp-server",
      llamaModelPath: "  /Users/dev/models/qwen3-coder.gguf  ",
    });
    expect(withPath.llamaModelPath).toBe("/Users/dev/models/qwen3-coder.gguf");

    const withBlankPath = normalizeRuntimeConfig({
      profileId: "llama-cpp-server",
      llamaModelPath: "   ",
    });
    expect(withBlankPath.llamaModelPath).toBeUndefined();
  });
});

describe("extractPortFromBaseUrl", () => {
  it("parses valid ports in range 1024..=65535", () => {
    expect(extractPortFromBaseUrl("http://localhost:11434/v1", "ollama")).toBe(11434);
    expect(extractPortFromBaseUrl("http://127.0.0.1:9000/v1", "mlx")).toBe(9000);
    expect(extractPortFromBaseUrl("http://localhost:1024/v1", "llama_cpp")).toBe(1024);
    expect(extractPortFromBaseUrl("http://localhost:65535/v1", "openai_compatible")).toBe(65535);
  });

  it("falls back to backend defaults for missing, out-of-range, or invalid URLs", () => {
    expect(extractPortFromBaseUrl("http://localhost/v1", "ollama")).toBe(11434);
    expect(extractPortFromBaseUrl("http://localhost/v1", "mlx")).toBe(8080);
    expect(extractPortFromBaseUrl("http://localhost:80/v1", "llama_cpp")).toBe(8080);
    expect(extractPortFromBaseUrl("http://localhost:1023/v1", "ollama")).toBe(11434);
    expect(extractPortFromBaseUrl("not-a-url", "ollama")).toBe(11434);
    expect(extractPortFromBaseUrl("not-a-url", "openai_compatible")).toBe(8080);
  });
});

describe("buildRuntimeLaunchCommand", () => {
  it("builds loopback-safe launch commands for all 4 backends", () => {
    const ollamaConfig = createRuntimeConfigFromProfile("m4-pro-48gb");
    expect(buildRuntimeLaunchCommand(ollamaConfig)).toBe(
      "OLLAMA_HOST=127.0.0.1:11434 OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=q8_0 ollama serve",
    );

    const mlxConfig = createRuntimeConfigFromProfile("mlx-local-server");
    expect(buildRuntimeLaunchCommand(mlxConfig)).toBe(
      "mlx_lm.server --model mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit --host 127.0.0.1 --port 8080",
    );

    const llamaDefaultConfig = createRuntimeConfigFromProfile("llama-cpp-server");
    expect(buildRuntimeLaunchCommand(llamaDefaultConfig)).toBe(
      "llama-server -m /path/to/model.gguf --host 127.0.0.1 --port 8080 -c 32768 --cache-reuse 256",
    );

    const llamaCustomConfig = {
      ...llamaDefaultConfig,
      baseUrl: "http://127.0.0.1:9090/v1",
      llamaModelPath: "  /models/qwen3-30b.gguf  ",
    };
    expect(buildRuntimeLaunchCommand(llamaCustomConfig)).toBe(
      "llama-server -m /models/qwen3-30b.gguf --host 127.0.0.1 --port 9090 -c 32768 --cache-reuse 256",
    );

    const openaiConfig = {
      ...createRuntimeConfigFromProfile("m1-16gb"),
      backend: "openai_compatible" as const,
      baseUrl: "http://127.0.0.1:1234/v1",
    };
    expect(buildRuntimeLaunchCommand(openaiConfig)).toBe(
      "# Start your local OpenAI-compatible server on http://127.0.0.1:1234/v1",
    );
  });
});
