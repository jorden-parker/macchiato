import type { MemoryEntry, MemorySnapshot, PlaybookId, ProjectStackReport } from "../types/studio";
import { selectKnowledgeCards } from "./knowledge";

const MAX_GLOBAL_MEMORIES = 12;
const MAX_PROJECT_MEMORIES = 20;

export interface EngineeringPlaybook {
  id: PlaybookId;
  label: string;
  shortDescription: string;
  instructions: string;
}

export const ENGINEERING_PLAYBOOKS: EngineeringPlaybook[] = [
  {
    id: "clean-code",
    label: "Clean Code",
    shortDescription: "Zero comments, expressive names, SOLID & KISS",
    instructions: [
      "Follow SOLID and KISS principles strictly.",
      "Do NOT write code comments. Make every function, variable, type, and module self-documenting through clear, descriptive naming.",
      "Keep functions small, focused, and easy to read. Prefer simple, direct solutions over premature abstractions.",
    ].join(" "),
  },
  {
    id: "tdd",
    label: "TDD Loop",
    shortDescription: "Red → Green → Refactor with unit tests",
    instructions: [
      "Use Test-Driven Development: first write or update focused unit tests that define the expected behavior, run the test suite to verify the failure, implement the cleanest code to make tests pass, then refactor while keeping tests green.",
    ].join(" "),
  },
  {
    id: "frontend",
    label: "Frontend Craft",
    shortDescription: "Modern UI frameworks, responsive layout, a11y",
    instructions: [
      "Build sleek, modern, accessible interfaces matching the workspace's exact framework and UI library versions (React, Next.js, Vue, Svelte, Tailwind, shadcn/ui, etc.).",
      "Use semantic HTML, keyboard accessibility, crisp visual hierarchy, and responsive layouts. After UI edits, offer or launch the dev server and open the internal preview browser.",
    ].join(" "),
  },
  {
    id: "backend",
    label: "Backend & Data",
    shortDescription: "APIs, validation, schemas, security hygiene",
    instructions: [
      "Design clean, well-typed APIs and data models with explicit boundary validation, clear error handling, parameterized queries, and zero hardcoded secrets.",
    ].join(" "),
  },
];

function formatShadcnSummary(stack: ProjectStackReport): string | null {
  const shadcn = stack.shadcnConfig;
  if (!shadcn) {
    return null;
  }

  const parts: string[] = [];
  if (shadcn.uiAlias) {
    parts.push(`uiAlias=${shadcn.uiAlias}`);
  }
  if (shadcn.utilsAlias) {
    parts.push(`utilsAlias=${shadcn.utilsAlias}`);
  }
  if (shadcn.rsc !== null) {
    parts.push(`rsc=${String(shadcn.rsc)}`);
  }
  if (shadcn.iconLibrary) {
    parts.push(`iconLibrary=${shadcn.iconLibrary}`);
  }
  if (shadcn.installedComponents.length > 0) {
    parts.push(`installedComponents=[${shadcn.installedComponents.join(", ")}]`);
  } else {
    parts.push("installedComponents=[]");
  }

  return `shadcn/ui: ${parts.join("; ")}`;
}

function formatMemoryLine(entry: MemoryEntry): string {
  const tagsSuffix = entry.tags.length > 0 ? ` [${entry.tags.join(", ")}]` : "";
  return `- (${entry.category}) ${entry.content.trim()}${tagsSuffix}`;
}

export function composeSystemPrompt(
  activePlaybooks: PlaybookId[],
  stack: ProjectStackReport | null,
  memories?: MemorySnapshot | null,
): string {
  const sections: string[] = [
    "You are Macchiato, a fast, local, full-stack software engineering assistant running completely on-device.",
    "Be concise, decisive, and action-oriented. Do not overthink or ramble; read the relevant files, make surgical edits, verify with tests or typechecks, and report clearly.",
    "Always inspect existing project files before modifying them so your edits match the repository's real conventions and dependencies.",
    "Never attempt to read or expose secret files (.env, private keys, credentials) or run destructive system commands.",
    [
      "Tool efficiency & engineering workflow:",
      "- Batch independent read-only tool calls (find_files, read_file, search_code, lookup_package_api, search_docs) in parallel in a single turn.",
      "- Prefer surgical edit_file or multi_edit changes over rewriting entire files with write_file.",
      "- Before guessing a third-party or UI library API (or when scaffolding a modern web framework in a new repo), check lookup_package_api or search_docs.",
      "- Use get_dev_server_logs if a running dev server reports build or runtime errors.",
      "- Use remember_fact sparingly for durable user preferences, repo conventions, or non-obvious commands (never store secrets).",
    ].join("\n"),
  ];

  const enabledInstructions = ENGINEERING_PLAYBOOKS.filter((playbook) =>
    activePlaybooks.includes(playbook.id),
  ).map((playbook) => `- ${playbook.label}: ${playbook.instructions}`);

  if (enabledInstructions.length > 0) {
    sections.push(`Active engineering standards:\n${enabledInstructions.join("\n")}`);
  }

  if (stack) {
    const versionEntries = Object.entries(stack.frameworkVersions ?? {}).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    const stackLines = [
      `Workspace: ${stack.projectName}`,
      stack.languages.length > 0 ? `Languages: ${stack.languages.join(", ")}` : null,
      stack.frameworks.length > 0 ? `Frameworks: ${stack.frameworks.join(", ")}` : null,
      versionEntries.length > 0
        ? `Framework versions: ${versionEntries.map(([name, ver]) => `${name}@${ver}`).join(", ")}`
        : null,
      stack.nextRouter ? `Next.js router: ${stack.nextRouter}` : null,
      stack.stylingAndUi.length > 0 ? `Styling/UI: ${stack.stylingAndUi.join(", ")}` : null,
      stack.tailwindVersion !== null ? `Tailwind version: v${stack.tailwindVersion}` : null,
      formatShadcnSummary(stack),
      stack.testRunners.length > 0 ? `Test runners: ${stack.testRunners.join(", ")}` : null,
      stack.packageManager ? `Package manager: ${stack.packageManager}` : null,
      Object.keys(stack.scripts).length > 0
        ? `Available scripts: ${Object.keys(stack.scripts).join(", ")}`
        : null,
    ].filter(Boolean);

    sections.push(`Detected workspace stack:\n${stackLines.join("\n")}`);

    const knowledgeCards = selectKnowledgeCards(stack);
    if (knowledgeCards.length > 0) {
      const formattedCards = knowledgeCards
        .map(
          (card) => `### ${card.title}\n${card.bullets.map((bullet) => `- ${bullet}`).join("\n")}`,
        )
        .join("\n\n");
      sections.push(`Framework & web standards:\n${formattedCards}`);
    }

    if (stack.projectRules && stack.projectRules.trim().length > 0) {
      sections.push(`Workspace rules:\n${stack.projectRules.trim()}`);
    }

    if (stack.repoMap && stack.repoMap.trim().length > 0) {
      sections.push(`Repository map:\n${stack.repoMap.trim()}`);
    }
  }

  if (memories) {
    const globalEntries = memories.global.slice(0, MAX_GLOBAL_MEMORIES);
    const projectEntries = memories.project.slice(0, MAX_PROJECT_MEMORIES);

    if (globalEntries.length > 0 || projectEntries.length > 0) {
      const memoryParts: string[] = ["Saved memories:"];
      if (globalEntries.length > 0) {
        memoryParts.push(`Global preferences:\n${globalEntries.map(formatMemoryLine).join("\n")}`);
      }
      if (projectEntries.length > 0) {
        memoryParts.push(`Project memories:\n${projectEntries.map(formatMemoryLine).join("\n")}`);
      }
      sections.push(memoryParts.join("\n"));
    }
  }

  return sections.join("\n\n");
}
