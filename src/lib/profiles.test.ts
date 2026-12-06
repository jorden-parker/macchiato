import { describe, expect, it } from "vitest";
import { createRuntimeConfigFromProfile, HARDWARE_PROFILES } from "./profiles";

describe("HARDWARE_PROFILES", () => {
  it("includes M4 Pro (48GB) work, M1 (16GB) personal, Pure MLX, and llama.cpp profiles", () => {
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
    expect(m4Profile?.recommendedModel).toBe("qwen3-coder:30b");
    expect(m4Profile?.contextWindow).toBe(65536);

    expect(m1Profile?.label).toContain("M1 (16GB)");
    expect(m1Profile?.recommendedModel).toBe("qwen2.5-coder:7b");
    expect(m1Profile?.contextWindow).toBe(16384);

    expect(mlxProfile?.label).toContain("Pure MLX");
    expect(mlxProfile?.recommendedModel).toBe("mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit");

    expect(llamaCppProfile?.label).toContain("llama.cpp");
    expect(llamaCppProfile?.recommendedModel).toBe("qwen3-coder-30b");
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
    });
  });
});
