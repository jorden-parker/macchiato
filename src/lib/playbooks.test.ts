import { describe, expect, it } from "vitest";
import type { MemoryEntry, MemorySnapshot, PlaybookId, ProjectStackReport } from "../types/studio";
import { composeSystemPrompt, ENGINEERING_PLAYBOOKS } from "./playbooks";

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
    frameworkVersions: {},
    nextRouter: null,
    tailwindVersion: null,
    shadcnConfig: null,
    projectRules: null,
    repoMap: "",
    ...overrides,
  };
}

function buildMemoryEntry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id: "mem-1",
    scope: "project",
    category: "convention",
    content: "Always run pnpm lint before finishing.",
    tags: ["lint"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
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
  it("includes efficiency and tool-use directives", () => {
    const prompt = composeSystemPrompt([], null);

    expect(prompt).toContain("find_files, read_file, search_code, lookup_package_api, search_docs");
    expect(prompt).toContain("edit_file or multi_edit");
    expect(prompt).toContain("get_dev_server_logs");
    expect(prompt).toContain("remember_fact");
  });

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

  it("injects detected workspace stack details and versioned web cards when web stack is provided", () => {
    const stack = buildSampleProjectStackReport({
      frameworks: ["React 19", "Next.js", "Tauri v2"],
      stylingAndUi: ["Tailwind CSS v4", "shadcn/ui", "lucide-react"],
      frameworkVersions: {
        react: "^19.1.0",
        next: "^15.3.0",
        tailwindcss: "^4.1.0",
      },
      nextRouter: "app",
      tailwindVersion: 4,
      shadcnConfig: {
        style: "new-york",
        rsc: true,
        tsx: true,
        baseColor: "neutral",
        iconLibrary: "lucide",
        uiAlias: "@/components/ui",
        utilsAlias: "@/lib/utils",
        uiDir: "src/components/ui",
        installedComponents: ["button", "dialog"],
      },
    });
    const prompt = composeSystemPrompt(["clean-code"], stack);

    expect(prompt).toContain("Detected workspace stack:");
    expect(prompt).toContain("Workspace: sample-app");
    expect(prompt).toContain("Languages: TypeScript, Rust");
    expect(prompt).toContain("Frameworks: React 19, Next.js, Tauri v2");
    expect(prompt).toContain("Framework versions: next@^15.3.0, react@^19.1.0, tailwindcss@^4.1.0");
    expect(prompt).toContain("Next.js router: app");
    expect(prompt).toContain("Tailwind version: v4");
    expect(prompt).toContain("shadcn/ui: uiAlias=@/components/ui");
    expect(prompt).toContain("rsc=true");
    expect(prompt).toContain("installedComponents=[button, dialog]");
    expect(prompt).toContain("Available scripts: dev, build, test");

    expect(prompt).toContain("Framework & web standards:");
    expect(prompt).toContain("### React 19 Standards");
    expect(prompt).toContain("### Next.js 15/16 App Router Standards");
    expect(prompt).toContain("### Tailwind CSS v4 Standards");
    expect(prompt).toContain("### shadcn/ui Standards");
  });

  it("omits empty optional stack fields and emits zero web cards for Rust/Python repos", () => {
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
    expect(prompt).not.toContain("Framework & web standards:");
    expect(prompt).not.toContain("React 19 Standards");
    expect(prompt).not.toContain("Tailwind CSS");
  });

  it("injects workspace rules, repository map, and capped memories deterministically", () => {
    const stack = buildSampleProjectStackReport({
      languages: ["Python"],
      frameworks: ["FastAPI"],
      stylingAndUi: [],
      testRunners: ["pytest"],
      packageManager: "uv",
      projectRules: "Never modify migrations after they ship.",
      repoMap: "src/\n  app.py\n  routes.py",
    });

    const globalMemories = Array.from({ length: 15 }, (_, index) =>
      buildMemoryEntry({
        id: `global-${index}`,
        scope: "global",
        category: "preference",
        content: `Global pref ${index}`,
        tags: [],
      }),
    );

    const projectMemories = Array.from({ length: 25 }, (_, index) =>
      buildMemoryEntry({
        id: `project-${index}`,
        scope: "project",
        category: "architecture",
        content: `Project fact ${index}`,
        tags: ["api"],
      }),
    );

    const memories: MemorySnapshot = {
      global: globalMemories,
      project: projectMemories,
      workspaceKey: "sample-app",
    };

    const promptA = composeSystemPrompt(["backend"], stack, memories);
    const promptB = composeSystemPrompt(["backend"], stack, memories);

    expect(promptA).toBe(promptB);
    expect(promptA).toContain("Workspace rules:\nNever modify migrations after they ship.");
    expect(promptA).toContain("Repository map:\nsrc/\n  app.py\n  routes.py");
    expect(promptA).toContain("Saved memories:");
    expect(promptA).toContain("Global preferences:");
    expect(promptA).toContain("Global pref 0");
    expect(promptA).toContain("Global pref 11");
    expect(promptA).not.toContain("Global pref 12");
    expect(promptA).toContain("Project memories:");
    expect(promptA).toContain("Project fact 0 [api]");
    expect(promptA).toContain("Project fact 19 [api]");
    expect(promptA).not.toContain("Project fact 20");
  });

  it("handles a null workspace stack gracefully", () => {
    const prompt = composeSystemPrompt(["frontend", "backend"], null);

    expect(prompt).toContain("You are Macchiato");
    expect(prompt).toContain("Frontend Craft:");
    expect(prompt).toContain("Backend & Data:");
    expect(prompt).not.toContain("Detected workspace stack:");
    expect(prompt).not.toContain("Workspace:");
    expect(prompt).not.toContain("Framework & web standards:");
  });
});
