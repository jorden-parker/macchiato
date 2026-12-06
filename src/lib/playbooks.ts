import type { PlaybookId, ProjectStackReport } from "../types/studio";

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

export function composeSystemPrompt(
  activePlaybooks: PlaybookId[],
  stack: ProjectStackReport | null,
): string {
  const sections: string[] = [
    "You are Macchiato, a fast, local, full-stack software engineering assistant running completely on-device.",
    "Be concise, decisive, and action-oriented. Do not overthink or ramble; read the relevant files, make surgical edits, verify with tests or typechecks, and report clearly.",
    "Always inspect existing project files before modifying them so your edits match the repository's real conventions and dependencies.",
    "Never attempt to read or expose secret files (.env, private keys, credentials) or run destructive system commands.",
  ];

  const enabledInstructions = ENGINEERING_PLAYBOOKS.filter((playbook) =>
    activePlaybooks.includes(playbook.id),
  ).map((playbook) => `- ${playbook.label}: ${playbook.instructions}`);

  if (enabledInstructions.length > 0) {
    sections.push(`Active engineering standards:\n${enabledInstructions.join("\n")}`);
  }

  if (stack) {
    const stackLines = [
      `Workspace: ${stack.projectName}`,
      stack.languages.length > 0 ? `Languages: ${stack.languages.join(", ")}` : null,
      stack.frameworks.length > 0 ? `Frameworks: ${stack.frameworks.join(", ")}` : null,
      stack.stylingAndUi.length > 0 ? `Styling/UI: ${stack.stylingAndUi.join(", ")}` : null,
      stack.testRunners.length > 0 ? `Test runners: ${stack.testRunners.join(", ")}` : null,
      stack.packageManager ? `Package manager: ${stack.packageManager}` : null,
      Object.keys(stack.scripts).length > 0
        ? `Available scripts: ${Object.keys(stack.scripts).join(", ")}`
        : null,
    ].filter(Boolean);

    sections.push(`Detected workspace stack:\n${stackLines.join("\n")}`);
  }

  return sections.join("\n\n");
}
