import { describe, expect, it, vi } from "vitest";
import type { ChatTurn, ConversationCheckpoint, ToolCallRecord } from "../types/studio";
import {
  AUTO_COMPACT_THRESHOLD_PERCENT,
  buildCompactionPromptMessages,
  buildContextWireMessages,
  buildDeterministicCheckpointSummary,
  buildTurnToolDigest,
  buildWorkingContextFooter,
  compactConversationTurns,
  computeContextUsageMetrics,
  DEFAULT_KEEP_RECENT_TURNS,
  deriveSessionTitle,
  estimateTextTokens,
  selectUncoveredTurns,
} from "./context";

function makeTurn(overrides: Partial<ChatTurn> = {}): ChatTurn {
  return {
    id: "turn-1",
    role: "user",
    content: "Hello",
    toolCalls: [],
    createdAt: "2026-12-06T00:00:00.000Z",
    ...overrides,
  };
}

function makeToolCall(overrides: Partial<ToolCallRecord> = {}): ToolCallRecord {
  return {
    id: "tc-1",
    name: "read_file",
    argumentsJson: JSON.stringify({ relative_path: "src/App.tsx" }),
    status: "completed",
    ...overrides,
  };
}

describe("estimateTextTokens", () => {
  it("returns 0 for empty string and uses Math.ceil(length / 3.8) otherwise", () => {
    expect(estimateTextTokens("")).toBe(0);
    expect(estimateTextTokens("abcd")).toBe(2);
    expect(estimateTextTokens("x".repeat(38))).toBe(10);
  });
});

describe("deriveSessionTitle", () => {
  it('returns "New Session" when there are no non-empty user turns', () => {
    expect(deriveSessionTitle([])).toBe("New Session");
    expect(
      deriveSessionTitle([
        makeTurn({ id: "t1", role: "assistant", content: "Welcome!" }),
        makeTurn({ id: "t2", role: "user", content: "   \n\t  " }),
      ]),
    ).toBe("New Session");
  });

  it("derives a single-line title from the first user turn and truncates cleanly at 52 chars", () => {
    expect(
      deriveSessionTitle([
        makeTurn({ id: "t1", role: "assistant", content: "Ignored" }),
        makeTurn({ id: "t2", role: "user", content: "  Fix   the\nlogin   modal  " }),
      ]),
    ).toBe("Fix the login modal");

    const longTitle = deriveSessionTitle([
      makeTurn({
        id: "t3",
        role: "user",
        content:
          "Refactor the contextual memory compaction pipeline to preserve tool call digests cleanly",
      }),
    ]);

    expect(longTitle.length).toBeLessThanOrEqual(52);
    expect(longTitle.endsWith("…")).toBe(true);
    expect(longTitle).not.toContain("\n");
  });
});

describe("selectUncoveredTurns", () => {
  const turns: ChatTurn[] = [
    makeTurn({ id: "t1", role: "user", content: "One" }),
    makeTurn({ id: "t2", role: "assistant", content: "Two" }),
    makeTurn({ id: "t3", role: "user", content: "Three" }),
    makeTurn({ id: "t4", role: "assistant", content: "Four" }),
  ];

  it("returns all turns when checkpoint is null or compactedThroughTurnId is not found", () => {
    expect(selectUncoveredTurns(turns, null)).toEqual(turns);
    expect(
      selectUncoveredTurns(turns, {
        summary: "old",
        compactedTurnCount: 2,
        compactedThroughTurnId: "missing-id",
        updatedAt: "2026-12-06T00:00:00.000Z",
      }),
    ).toEqual(turns);
  });

  it("returns only turns strictly after compactedThroughTurnId", () => {
    const uncovered = selectUncoveredTurns(turns, {
      summary: "Summarized t1-t2",
      compactedTurnCount: 2,
      compactedThroughTurnId: "t2",
      updatedAt: "2026-12-06T00:00:00.000Z",
    });

    expect(uncovered.map((t) => t.id)).toEqual(["t3", "t4"]);
  });
});

describe("buildTurnToolDigest", () => {
  it("returns null when a turn has no tool calls", () => {
    expect(buildTurnToolDigest(makeTurn({ role: "assistant", toolCalls: [] }))).toBeNull();
  });

  it("summarizes reads, edits with unified diff counts, commands, lookups, and memories", () => {
    const sampleDiff = [
      "--- a/src/App.tsx",
      "+++ b/src/App.tsx",
      "@@ -10,3 +10,4 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      "+const c = 4;",
    ].join("\n");

    const turn = makeTurn({
      id: "t-assistant",
      role: "assistant",
      toolCalls: [
        makeToolCall({
          id: "c1",
          name: "read_file",
          argumentsJson: JSON.stringify({ relative_path: "src/App.tsx" }),
        }),
        makeToolCall({
          id: "c2",
          name: "read_file",
          argumentsJson: JSON.stringify({ relative_path: "src/App.tsx" }),
        }),
        makeToolCall({
          id: "c3",
          name: "list_dir",
          argumentsJson: JSON.stringify({ relative_path: "src/lib" }),
        }),
        makeToolCall({
          id: "c4",
          name: "find_files",
          argumentsJson: JSON.stringify({ pattern: "*.test.ts" }),
        }),
        makeToolCall({
          id: "c5",
          name: "search_code",
          argumentsJson: JSON.stringify({ query: "compactConversationTurns" }),
        }),
        makeToolCall({
          id: "c6",
          name: "edit_file",
          argumentsJson: JSON.stringify({ relative_path: "src/App.tsx" }),
          unifiedDiff: sampleDiff,
          status: "completed",
        }),
        makeToolCall({
          id: "c7",
          name: "write_file",
          argumentsJson: JSON.stringify({ relative_path: "src/lib/new.ts" }),
          status: "rejected",
        }),
        makeToolCall({
          id: "c8",
          name: "run_command",
          argumentsJson: JSON.stringify({ command: "pnpm test" }),
          status: "error",
          output: "Exit code: 1\n\nSTDERR:\nFAIL src/lib/context.test.ts",
        }),
        makeToolCall({
          id: "c9",
          name: "lookup_package_api",
          argumentsJson: JSON.stringify({ package_name: "vitest", symbol_query: "describe" }),
        }),
        makeToolCall({
          id: "c10",
          name: "search_docs",
          argumentsJson: JSON.stringify({ query: "dialog popover" }),
        }),
        makeToolCall({
          id: "c11",
          name: "get_dev_server_logs",
          argumentsJson: JSON.stringify({ server_id: "vite" }),
        }),
        makeToolCall({
          id: "c12",
          name: "remember_fact",
          argumentsJson: JSON.stringify({
            scope: "project",
            category: "command",
            content: "Use pnpm test for Vitest",
          }),
        }),
      ],
    });

    const digest = buildTurnToolDigest(turn);
    expect(digest).not.toBeNull();
    expect(digest).toContain("src/App.tsx");
    expect(digest).toContain("dir:src/lib");
    expect(digest).toContain("find:*.test.ts");
    expect(digest).toContain('search:"compactConversationTurns"');
    expect(digest).toContain("src/App.tsx (+2/-1)");
    expect(digest).toContain("src/lib/new.ts [rejected]");
    expect(digest).toContain("`pnpm test` -> exit 1 (FAIL src/lib/context.test.ts)");
    expect(digest).toContain("vitest.describe");
    expect(digest).toContain('docs:"dialog popover"');
    expect(digest).toContain("logs:vite");
    expect(digest).toContain("remember(project/command): Use pnpm test for Vitest");
    expect(digest?.match(/Read:[^\n]*/)?.[0].split("src/App.tsx").length).toBe(2);
  });

  it("caps the total digest at 750 characters", () => {
    const manyCalls = Array.from({ length: 40 }, (_, index) =>
      makeToolCall({
        id: `call-${index}`,
        name: "read_file",
        argumentsJson: JSON.stringify({
          relative_path: `src/very/long/nested/directory/module-name-${index}.ts`,
        }),
      }),
    );

    const digest = buildTurnToolDigest(makeTurn({ role: "assistant", toolCalls: manyCalls }));
    expect(digest).not.toBeNull();
    expect((digest ?? "").length).toBeLessThanOrEqual(750);
  });
});

describe("buildWorkingContextFooter", () => {
  it("returns null when no active file, server URL, or touched files exist", () => {
    expect(
      buildWorkingContextFooter({
        activeFilePath: null,
        activeServerUrl: null,
        turns: [
          makeTurn({
            role: "assistant",
            toolCalls: [
              makeToolCall({
                name: "edit_file",
                argumentsJson: JSON.stringify({ relative_path: "src/ignored.ts" }),
                status: "rejected",
              }),
            ],
          }),
        ],
        checkpoint: null,
      }),
    ).toBeNull();
  });

  it("caps working file ledger to the 14 most recently touched deduplicated paths", () => {
    const calls = Array.from({ length: 16 }, (_, idx) =>
      makeToolCall({
        id: `f-${idx}`,
        name: idx % 2 === 0 ? "read_file" : "edit_file",
        argumentsJson: JSON.stringify({ relative_path: `src/file-${idx}.ts` }),
      }),
    );
    calls.push(
      makeToolCall({
        id: "f-revisit",
        name: "write_file",
        argumentsJson: JSON.stringify({ relative_path: "src/file-0.ts" }),
      }),
    );

    const footer = buildWorkingContextFooter({
      activeFilePath: "src/App.tsx",
      activeServerUrl: "http://localhost:1420",
      turns: [makeTurn({ role: "assistant", toolCalls: calls })],
      checkpoint: null,
    });

    expect(footer).not.toBeNull();
    expect(footer).toContain("Active file in viewer: src/App.tsx");
    expect(footer).toContain("Running dev server: http://localhost:1420");
    expect(footer).toContain("src/file-0.ts");
    expect(footer).toContain("src/file-15.ts");
    expect(footer).not.toContain("src/file-1.ts");
    expect(footer).not.toContain("src/file-2.ts");
  });
});

describe("buildContextWireMessages", () => {
  it("keeps the system prompt immutable, enforces strict alternation with checkpoints, preserves tool digests, and appends footer only to the last user turn", () => {
    const systemPrompt = "SYSTEM_PROMPT_STABLE_PREFIX";
    const checkpoint: ConversationCheckpoint = {
      summary: "## Current Goal\n- Build memory system",
      compactedTurnCount: 4,
      compactedThroughTurnId: "t4",
      updatedAt: "2026-12-06T00:00:00.000Z",
    };

    const turns: ChatTurn[] = [
      makeTurn({ id: "t1", role: "user", content: "Old user 1" }),
      makeTurn({ id: "t2", role: "assistant", content: "Old assistant 1" }),
      makeTurn({ id: "t3", role: "user", content: "Old user 2" }),
      makeTurn({ id: "t4", role: "assistant", content: "Old assistant 2" }),
      makeTurn({ id: "t5", role: "user", content: "Active question 1" }),
      makeTurn({
        id: "t6",
        role: "assistant",
        content: "Edited context types.",
        toolCalls: [
          makeToolCall({
            id: "tc-edit",
            name: "edit_file",
            argumentsJson: JSON.stringify({ relative_path: "src/types/studio.ts" }),
            unifiedDiff: "@@ -1,1 +1,2 @@\n+export interface X {}",
          }),
        ],
      }),
      makeTurn({ id: "t7", role: "user", content: "Now add unit tests." }),
    ];

    const wire = buildContextWireMessages({
      systemPrompt,
      turns,
      checkpoint,
      activeFilePath: "src/lib/context.ts",
      activeServerUrl: "http://localhost:5173",
    });

    expect(wire[0]).toEqual({ role: "system", content: systemPrompt });
    expect(wire[1]?.role).toBe("user");
    expect(String(wire[1]?.content)).toContain(
      "[Working Context Checkpoint — summarizes earlier 4 turns]",
    );
    expect(String(wire[1]?.content)).toContain("## Current Goal");
    expect(wire[2]).toEqual({
      role: "assistant",
      content:
        "Understood. I have the full working context checkpoint and will continue from here.",
    });

    // Uncovered turns start at t5
    expect(wire[3]).toEqual({ role: "user", content: "Active question 1" });
    expect(wire[4]?.role).toBe("assistant");
    expect(String(wire[4]?.content)).toContain("Edited context types.");
    expect(String(wire[4]?.content)).toContain("[Turn Tool Activity]");
    expect(String(wire[4]?.content)).toContain("src/types/studio.ts (+1/-0)");

    // Volatile footer is ONLY on the last user message (t7)
    expect(wire[5]?.role).toBe("user");
    expect(String(wire[5]?.content)).toContain("Now add unit tests.");
    expect(String(wire[5]?.content)).toContain("[Working Context]");
    expect(String(wire[5]?.content)).toContain("Active file in viewer: src/lib/context.ts");
    expect(String(wire[5]?.content)).toContain("Running dev server: http://localhost:5173");
    expect(String(wire[5]?.content)).toContain("src/types/studio.ts");

    // Verify strict alternation across non-system messages
    const roles = wire.slice(1).map((m) => m.role);
    expect(roles).toEqual(["user", "assistant", "user", "assistant", "user"]);
  });
});

describe("computeContextUsageMetrics", () => {
  it("requires both >= 70% context utilization and >= 6 uncovered turns for shouldAutoCompact", () => {
    const turns6 = Array.from({ length: 6 }, (_, i) =>
      makeTurn({
        id: `t-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        content: "A".repeat(400),
      }),
    );

    const highUsageFewTurns = computeContextUsageMetrics({
      systemPrompt: "S".repeat(1000),
      turns: turns6.slice(0, 4),
      checkpoint: null,
      contextWindow: 500,
    });
    expect(highUsageFewTurns.percentUsed).toBeGreaterThanOrEqual(AUTO_COMPACT_THRESHOLD_PERCENT);
    expect(highUsageFewTurns.activeTurnCount).toBe(4);
    expect(highUsageFewTurns.shouldAutoCompact).toBe(false);

    const lowUsageManyTurns = computeContextUsageMetrics({
      systemPrompt: "System",
      turns: turns6,
      checkpoint: null,
      contextWindow: 32000,
    });
    expect(lowUsageManyTurns.percentUsed).toBeLessThan(AUTO_COMPACT_THRESHOLD_PERCENT);
    expect(lowUsageManyTurns.shouldAutoCompact).toBe(false);

    const highUsageManyTurns = computeContextUsageMetrics({
      systemPrompt: "System",
      turns: turns6,
      checkpoint: {
        summary: "Earlier",
        compactedTurnCount: 2,
        compactedThroughTurnId: "old-turn",
        updatedAt: "2026-12-06T00:00:00.000Z",
      },
      contextWindow: 700,
    });
    expect(highUsageManyTurns.percentUsed).toBeGreaterThanOrEqual(AUTO_COMPACT_THRESHOLD_PERCENT);
    expect(highUsageManyTurns.compactedTurnCount).toBe(2);
    expect(highUsageManyTurns.activeTurnCount).toBe(6);
    expect(highUsageManyTurns.shouldAutoCompact).toBe(true);
  });
});

describe("buildDeterministicCheckpointSummary & buildCompactionPromptMessages", () => {
  it("merges prior checkpoint and produces structured markdown within 2400 chars", () => {
    const prior: ConversationCheckpoint = {
      summary: "Previous summary details",
      compactedTurnCount: 2,
      compactedThroughTurnId: "t2",
      updatedAt: "2026-12-06T00:00:00.000Z",
    };
    const turns = [
      makeTurn({ id: "t3", role: "user", content: "Implement context compaction" }),
      makeTurn({
        id: "t4",
        role: "assistant",
        content: "Added compaction functions and tests.",
        toolCalls: [
          makeToolCall({
            id: "c1",
            name: "read_file",
            argumentsJson: JSON.stringify({ relative_path: "src/types/studio.ts" }),
          }),
          makeToolCall({
            id: "c2",
            name: "edit_file",
            argumentsJson: JSON.stringify({ relative_path: "src/lib/context.ts" }),
            unifiedDiff: "@@ -1,1 +1,3 @@\n+line1\n+line2",
          }),
          makeToolCall({
            id: "c3",
            name: "run_command",
            argumentsJson: JSON.stringify({ command: "pnpm exec tsc --noEmit" }),
            output: "Exit code: 0",
          }),
        ],
      }),
    ];

    const summary = buildDeterministicCheckpointSummary(turns, prior);
    expect(summary.length).toBeLessThanOrEqual(2400);
    expect(summary).toContain("## Earlier Context");
    expect(summary).toContain("Previous summary details");
    expect(summary).toContain("## Current Goal");
    expect(summary).toContain("Implement context compaction");
    expect(summary).toContain("## Files Read & Modified");
    expect(summary).toContain("src/lib/context.ts (+2/-0)");
    expect(summary).toContain("## Verification & Commands");
    expect(summary).toContain("pnpm exec tsc --noEmit");
    expect(summary).toContain("## Decisions & Progress");

    const promptMsgs = buildCompactionPromptMessages(turns, prior);
    expect(promptMsgs).toHaveLength(2);
    expect(promptMsgs[0]?.role).toBe("system");
    expect(String(promptMsgs[0]?.content)).toContain("## Open Next Steps");
    expect(promptMsgs[1]?.role).toBe("user");
    expect(String(promptMsgs[1]?.content)).toContain("[Previous Checkpoint]");
    expect(String(promptMsgs[1]?.content)).toContain("[Turn Tool Activity]");
  });
});

describe("compactConversationTurns", () => {
  const makeTurns = (count: number): ChatTurn[] =>
    Array.from({ length: count }, (_, idx) =>
      makeTurn({
        id: `t-${idx + 1}`,
        role: idx % 2 === 0 ? "user" : "assistant",
        content: `Turn ${idx + 1} content`,
      }),
    );

  it("returns null when uncovered turns do not exceed keepRecentTurns", async () => {
    const turns = makeTurns(DEFAULT_KEEP_RECENT_TURNS);
    const result = await compactConversationTurns({
      turns,
      previousCheckpoint: null,
    });
    expect(result).toBeNull();
  });

  it("uses LLM summary when valid (>= 40 chars) and tracks cumulative counts", async () => {
    const turns = makeTurns(8);
    const prior: ConversationCheckpoint = {
      summary: "Prior summary",
      compactedTurnCount: 3,
      compactedThroughTurnId: "t-2",
      updatedAt: "2026-12-06T00:00:00.000Z",
    };

    // Uncovered turns after t-2 are t-3..t-8 (6 turns). Keep 4 => compact t-3, t-4 (2 turns).
    const llmSummary =
      "## Current Goal\nImplement session persistence and context compaction across turns.";
    const summarizeWithLlm = vi.fn(async () => llmSummary);

    const checkpoint = await compactConversationTurns({
      turns,
      previousCheckpoint: prior,
      summarizeWithLlm,
    });

    expect(summarizeWithLlm).toHaveBeenCalledTimes(1);
    expect(checkpoint).not.toBeNull();
    expect(checkpoint?.summary).toBe(llmSummary);
    expect(checkpoint?.compactedTurnCount).toBe(5);
    expect(checkpoint?.compactedThroughTurnId).toBe("t-4");
  });

  it("falls back to deterministic summary when LLM fails or returns too-short output", async () => {
    const turns = makeTurns(6);

    const onError = await compactConversationTurns({
      turns,
      previousCheckpoint: null,
      summarizeWithLlm: async () => {
        throw new Error("Ollama offline");
      },
    });
    expect(onError).not.toBeNull();
    expect(onError?.compactedTurnCount).toBe(2);
    expect(onError?.compactedThroughTurnId).toBe("t-2");
    expect(onError?.summary).toContain("## Current Goal");
    expect(onError?.summary).toContain("Turn 1 content");

    const onShort = await compactConversationTurns({
      turns,
      previousCheckpoint: null,
      keepRecentTurns: 1, // clamped to minimum 2 => compacts t-1..t-4
      summarizeWithLlm: async () => "Too short",
    });
    expect(onShort).not.toBeNull();
    expect(onShort?.compactedTurnCount).toBe(4);
    expect(onShort?.compactedThroughTurnId).toBe("t-4");
    expect(onShort?.summary).toContain("## Current Goal");
  });
});
