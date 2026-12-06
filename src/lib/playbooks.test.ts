import { describe, expect, it } from "vitest";
import { composeSystemPrompt, ENGINEERING_PLAYBOOKS } from "./playbooks";
import type { PlaybookId, ProjectStackReport } from "../types/studio";

function buildSampleProjectStackReport(
  overrides: Partial<ProjectStackReport> = {},
): ProjectStackReport {
  return {
    workspacePath: "/Users/developer/src/sample-app",
    projectName: "sample-app",
    languages: ["TypeScript", "Rust"],
    frameworks: ["React 19", "Tauri v2"],
    stylingAndUi: ["Tailwind CSS v4", "lucide-react"],
    testRunners: ["Vitest"],
    packageManager: "pnpm",
    scripts: {
      dev: "vite",
      build: "tsc && vite build",
      test: "vitest run",
    },
    recommendedPlaybooks: ["clean-code", "tdd", "frontend"],
    ...overrides,
  };
}

describe("ENGINEERING_PLAYBOOKS", () => {
  it("defines all four expected engineering playbooks", () => {
    const playbookIds = ENGINEERING_PLAYBOOKS.map((playbook) => playbook.id);
    expect(playbookIds).toEqual(["clean-code", "tdd", "frontend", "backend"]);
  });
});

describe("composeSystemPrompt", () => {
  it("includes active playbook instructions for all enabled playbooks", () => {
    const allPlaybooks: PlaybookId[] = ["clean-code", "tdd", "frontend", "backend"];
    const prompt = composeSystemPrompt(allPlaybooks, null);

    expect(prompt).toContain("Active engineering standards:");
    expect(prompt).toContain("Clean Code:");
    expect(prompt).toContain("SOLID and KISS");
    expect(prompt).toContain("Do NOT write code comments");
    expect(prompt).toContain("TDD Loop:");
    expect(prompt).toContain("Test-Driven Development");
    expect(prompt).toContain("Frontend Craft:");
    expect(prompt).toContain("semantic HTML");
    expect(prompt).toContain("Backend & Data:");
    expect(prompt).toContain("parameterized queries");
  });

  it("includes only selected playbooks and excludes disabled playbooks", () => {
    const prompt = composeSystemPrompt(["clean-code", "tdd"], null);

    expect(prompt).toContain("Clean Code:");
    expect(prompt).toContain("SOLID and KISS");
    expect(prompt).toContain("Do NOT write code comments");
    expect(prompt).toContain("TDD Loop:");
    expect(prompt).toContain("Test-Driven Development");

    expect(prompt).not.toContain("Frontend Craft:");
    expect(prompt).not.toContain("semantic HTML");
    expect(prompt).not.toContain("Backend & Data:");
    expect(prompt).not.toContain("parameterized queries");
  });

  it("omits the active engineering standards section when no playbooks are enabled", () => {
    const prompt = composeSystemPrompt([], null);

    expect(prompt).toContain("You are Macchiato");
    expect(prompt).not.toContain("Active engineering standards:");
    expect(prompt).not.toContain("Clean Code:");
    expect(prompt).not.toContain("TDD Loop:");
    expect(prompt).not.toContain("Frontend Craft:");
    expect(prompt).not.toContain("Backend & Data:");
  });

  it("injects detected workspace stack details when ProjectStackReport is provided", () => {
    const stack = buildSampleProjectStackReport();
    const prompt = composeSystemPrompt(["clean-code"], stack);

    expect(prompt).toContain("Detected workspace stack:");
    expect(prompt).toContain("Workspace: sample-app");
    expect(prompt).toContain("Languages: TypeScript, Rust");
    expect(prompt).toContain("Frameworks: React 19, Tauri v2");
    expect(prompt).toContain("Styling/UI: Tailwind CSS v4, lucide-react");
    expect(prompt).toContain("Test runners: Vitest");
    expect(prompt).toContain("Package manager: pnpm");
    expect(prompt).toContain("Available scripts: dev, build, test");
  });

  it("omits empty optional stack fields while keeping populated ones", () => {
    const minimalStack = buildSampleProjectStackReport({
      projectName: "minimal-cli",
      languages: ["Rust"],
      frameworks: [],
      stylingAndUi: [],
      testRunners: [],
      packageManager: null,
      scripts: {},
    });

    const prompt = composeSystemPrompt([], minimalStack);

    expect(prompt).toContain("Detected workspace stack:");
    expect(prompt).toContain("Workspace: minimal-cli");
    expect(prompt).toContain("Languages: Rust");
    expect(prompt).not.toContain("Frameworks:");
    expect(prompt).not.toContain("Styling/UI:");
    expect(prompt).not.toContain("Test runners:");
    expect(prompt).not.toContain("Package manager:");
    expect(prompt).not.toContain("Available scripts:");
  });

  it("handles a null workspace stack gracefully", () => {
    const prompt = composeSystemPrompt(["frontend", "backend"], null);

    expect(prompt).toContain("You are Macchiato");
    expect(prompt).toContain("Frontend Craft:");
    expect(prompt).toContain("Backend & Data:");
    expect(prompt).not.toContain("Detected workspace stack:");
    expect(prompt).not.toContain("Workspace:");
  });
});
