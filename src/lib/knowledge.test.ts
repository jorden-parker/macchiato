import { describe, expect, it } from "vitest";
import type { ProjectStackReport } from "../types/studio";
import {
  formatLocalWebDocsResults,
  parseMajorVersion,
  searchLocalWebDocs,
  selectKnowledgeCards,
} from "./knowledge";

function buildStack(overrides: Partial<ProjectStackReport> = {}): ProjectStackReport {
  return {
    workspacePath: "/Users/developer/src/app",
    projectName: "app",
    languages: [],
    frameworks: [],
    stylingAndUi: [],
    testRunners: [],
    packageManager: "pnpm",
    scripts: {},
    recommendedPlaybooks: [],
    frameworkVersions: {},
    nextRouter: null,
    tailwindVersion: null,
    shadcnConfig: null,
    projectRules: null,
    repoMap: "",
    ...overrides,
  };
}

describe("parseMajorVersion", () => {
  it("parses major versions from semver ranges and tags", () => {
    expect(parseMajorVersion("^19.1.0")).toBe(19);
    expect(parseMajorVersion("~18.3.1")).toBe(18);
    expect(parseMajorVersion(">=15.2.0")).toBe(15);
    expect(parseMajorVersion("v4.1.7")).toBe(4);
    expect(parseMajorVersion(undefined)).toBeNull();
    expect(parseMajorVersion("latest")).toBeNull();
  });
});

describe("selectKnowledgeCards", () => {
  it("returns an empty array for null stack or non-web repositories (Rust, Python, Go)", () => {
    expect(selectKnowledgeCards(null)).toEqual([]);

    expect(
      selectKnowledgeCards(
        buildStack({
          languages: ["Rust"],
          frameworks: ["Tokio", "Clap"],
          testRunners: ["cargo test"],
          packageManager: "cargo",
        }),
      ),
    ).toEqual([]);

    expect(
      selectKnowledgeCards(
        buildStack({
          languages: ["Python", "Go"],
          frameworks: ["FastAPI"],
          testRunners: ["pytest"],
          packageManager: "uv",
        }),
      ),
    ).toEqual([]);
  });

  it("emits React 19, Next.js 15/16 App Router, Tailwind v4, shadcn/ui, and Modern Web cards when detected", () => {
    const stack = buildStack({
      languages: ["TypeScript"],
      frameworks: ["Next.js", "React"],
      stylingAndUi: ["Tailwind CSS", "shadcn/ui"],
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
        installedComponents: ["button", "dialog", "input"],
      },
    });

    const cards = selectKnowledgeCards(stack);
    const ids = cards.map((card) => card.id);

    expect(ids).toEqual([
      "react-19",
      "nextjs-app-router",
      "tailwind-v4",
      "shadcn-ui",
      "modern-web-ts",
    ]);

    const reactCard = cards.find((card) => card.id === "react-19");
    expect(reactCard?.bullets.join(" ")).toContain("useActionState");
    expect(reactCard?.bullets.join(" ")).toContain("useOptimistic");
    expect(reactCard?.bullets.join(" ")).toContain("use()");
    expect(reactCard?.bullets.join(" ")).toContain("forwardRef");

    const nextCard = cards.find((card) => card.id === "nextjs-app-router");
    expect(nextCard?.bullets.join(" ")).toContain("params");
    expect(nextCard?.bullets.join(" ")).toContain("Server Components");
    expect(nextCard?.bullets.join(" ")).toContain("'use client'");
    expect(nextCard?.bullets.join(" ")).toContain("revalidatePath");

    const twCard = cards.find((card) => card.id === "tailwind-v4");
    expect(twCard?.bullets.join(" ")).toContain('@import "tailwindcss"');
    expect(twCard?.bullets.join(" ")).toContain("@theme");
    expect(twCard?.bullets.join(" ")).toContain("@custom-variant");
    expect(twCard?.bullets.join(" ")).toContain("@container");

    const shadcnCard = cards.find((card) => card.id === "shadcn-ui");
    expect(shadcnCard?.bullets.join(" ")).toContain("uiAlias=@/components/ui");
    expect(shadcnCard?.bullets.join(" ")).toContain("rsc=true");
    expect(shadcnCard?.bullets.join(" ")).toContain("button, dialog, input");
    expect(shadcnCard?.bullets.join(" ")).toContain("cn()");
    expect(shadcnCard?.bullets.join(" ")).toContain("bg-background");
    expect(shadcnCard?.bullets.join(" ")).toContain("shadcn@latest");
  });

  it("emits React 18, Pages Router, and Tailwind v3 cards when older versions are pinned", () => {
    const stack = buildStack({
      languages: ["TypeScript"],
      frameworks: ["Next.js", "React"],
      stylingAndUi: ["Tailwind CSS"],
      frameworkVersions: {
        react: "^18.3.1",
        next: "^14.2.0",
        tailwindcss: "^3.4.15",
      },
      nextRouter: "pages",
      tailwindVersion: 3,
    });

    const cards = selectKnowledgeCards(stack);
    const ids = cards.map((card) => card.id);

    expect(ids).toEqual(["react-18", "nextjs-pages", "tailwind-v3", "modern-web-ts"]);
  });

  it("emits Vue, Svelte 5, and Astro cards strictly when those frameworks are present", () => {
    const vueStack = buildStack({
      languages: ["TypeScript"],
      frameworks: ["Vue 3", "Nuxt"],
    });
    expect(selectKnowledgeCards(vueStack).map((c) => c.id)).toEqual(["vue-nuxt", "modern-web-ts"]);

    const svelteStack = buildStack({
      languages: ["TypeScript"],
      frameworks: ["Svelte 5", "SvelteKit"],
    });
    expect(selectKnowledgeCards(svelteStack).map((c) => c.id)).toEqual([
      "svelte-5",
      "modern-web-ts",
    ]);

    const astroStack = buildStack({
      languages: ["TypeScript"],
      frameworks: ["Astro"],
    });
    expect(selectKnowledgeCards(astroStack).map((c) => c.id)).toEqual(["astro", "modern-web-ts"]);
  });

  it("emits only Modern Web & TypeScript Standards for plain TypeScript/HTML projects", () => {
    const tsStack = buildStack({
      languages: ["TypeScript", "HTML"],
    });
    const cards = selectKnowledgeCards(tsStack);
    expect(cards.map((c) => c.id)).toEqual(["modern-web-ts"]);
  });
});

describe("searchLocalWebDocs", () => {
  it("works in null or empty greenfield repos for scaffolding queries", () => {
    const results = searchLocalWebDocs("useActionState form action", null);
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].id).toBe("react-19-use-action-state");

    const nextResults = searchLocalWebDocs("await params searchParams cookies", null, 2);
    expect(nextResults.length).toBe(2);
    expect(nextResults[0].id).toBe("nextjs-async-request-apis");
  });

  it("finds Tailwind v4, shadcn/ui, Svelte 5, and Astro entries accurately", () => {
    expect(searchLocalWebDocs("@theme tailwind v4 tokens", null)[0].id).toBe(
      "tailwind-v4-css-first-theme",
    );
    expect(searchLocalWebDocs("shadcn dialog aria title", null)[0].id).toBe(
      "shadcn-dialog-sheet-drawer",
    );
    expect(searchLocalWebDocs("svelte $state $derived runes", null)[0].id).toBe(
      "svelte-5-runes-sveltekit",
    );
    expect(searchLocalWebDocs("astro islands client:visible", null)[0].id).toBe(
      "astro-islands-collections",
    );
  });

  it("applies a gentle relevance boost for stack-matched frameworks without blocking unrelated lookups", () => {
    const reactStack = buildStack({
      languages: ["TypeScript"],
      frameworks: ["React"],
      frameworkVersions: { react: "^19.0.0" },
    });

    const dialogWithReact = searchLocalWebDocs("dialog", reactStack, 4);
    expect(dialogWithReact.some((entry) => entry.id === "shadcn-dialog-sheet-drawer")).toBe(true);

    const rustStack = buildStack({
      languages: ["Rust"],
    });
    const nextLookupInRustRepo = searchLocalWebDocs("nextjs server actions zod", rustStack, 2);
    expect(nextLookupInRustRepo.length).toBeGreaterThan(0);
    expect(nextLookupInRustRepo[0].id).toBe("nextjs-server-actions-validation");
  });

  it("respects limit and returns empty array when no keywords match", () => {
    expect(searchLocalWebDocs("react", null, 2)).toHaveLength(2);
    expect(searchLocalWebDocs("zzzznonexistenttokenxyz", null, 4)).toEqual([]);
  });
});

describe("formatLocalWebDocsResults", () => {
  it("formats entries with topic, frameworks, summary, and recipe", () => {
    const entries = searchLocalWebDocs("useOptimistic", null, 1);
    const formatted = formatLocalWebDocsResults(entries);

    expect(formatted).toContain("[1] React 19 useOptimistic");
    expect(formatted).toContain("Summary:");
    expect(formatted).toContain("Recipe:");
  });

  it("returns a helpful empty message when given no entries", () => {
    expect(formatLocalWebDocsResults([])).toBe(
      "No matching local web documentation entries found.",
    );
  });
});
