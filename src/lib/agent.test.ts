import { describe, expect, it } from "vitest";
import type { ChatTurn, RuntimeConfig } from "../types/studio";
import {
  buildVolatileTurnContext,
  compactWireMessagesIfNeeded,
  partitionToolExecutionBatches,
  READ_ONLY_TOOL_NAMES,
  resolveDisableThinkingForIteration,
} from "./agent";
import { createRuntimeConfigFromProfile } from "./profiles";

function buildConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    ...createRuntimeConfigFromProfile("m4-pro-48gb"),
    ...overrides,
  };
}

function buildTurn(overrides: Partial<ChatTurn> = {}): ChatTurn {
  return {
    id: "turn-1",
    role: "assistant",
    content: "Done.",
    toolCalls: [],
    createdAt: "2026-12-06T00:00:00.000Z",
    ...overrides,
  };
}

describe("resolveDisableThinkingForIteration", () => {
  it("uses config.disableThinking directly when adaptiveThinking is false", () => {
    const disabledConfig = buildConfig({ adaptiveThinking: false, disableThinking: true });
    const enabledConfig = buildConfig({ adaptiveThinking: false, disableThinking: false });

    expect(resolveDisableThinkingForIteration(disabledConfig, 0)).toBe(true);
    expect(resolveDisableThinkingForIteration(disabledConfig, 1)).toBe(true);
    expect(resolveDisableThinkingForIteration(disabledConfig, 4)).toBe(true);

    expect(resolveDisableThinkingForIteration(enabledConfig, 0)).toBe(false);
    expect(resolveDisableThinkingForIteration(enabledConfig, 1)).toBe(false);
    expect(resolveDisableThinkingForIteration(enabledConfig, 4)).toBe(false);
  });

  it("allows thinking on iteration 0 and disables thinking on iteration 1+ when adaptiveThinking is true", () => {
    const configWithDisableTrue = buildConfig({ adaptiveThinking: true, disableThinking: true });
    const configWithDisableFalse = buildConfig({ adaptiveThinking: true, disableThinking: false });

    expect(resolveDisableThinkingForIteration(configWithDisableTrue, 0)).toBe(false);
    expect(resolveDisableThinkingForIteration(configWithDisableTrue, 1)).toBe(true);
    expect(resolveDisableThinkingForIteration(configWithDisableTrue, 2)).toBe(true);

    expect(resolveDisableThinkingForIteration(configWithDisableFalse, 0)).toBe(false);
    expect(resolveDisableThinkingForIteration(configWithDisableFalse, 1)).toBe(true);
    expect(resolveDisableThinkingForIteration(configWithDisableFalse, 5)).toBe(true);
  });
});

describe("partitionToolExecutionBatches", () => {
  it("returns an empty array for empty calls", () => {
    expect(partitionToolExecutionBatches([])).toEqual([]);
  });

  it("groups consecutive read-only tools into parallel batches and isolates mutating tools in order", () => {
    const calls = [
      { id: "1", name: "list_dir" },
      { id: "2", name: "find_files" },
      { id: "3", name: "read_file" },
      { id: "4", name: "edit_file" },
      { id: "5", name: "multi_edit" },
      { id: "6", name: "search_code" },
      { id: "7", name: "lookup_package_api" },
      { id: "8", name: "search_docs" },
      { id: "9", name: "run_command" },
      { id: "10", name: "get_dev_server_logs" },
      { id: "11", name: "search_memory" },
      { id: "12", name: "remember_fact" },
    ];

    const batches = partitionToolExecutionBatches(calls);

    expect(batches).toEqual([
      {
        parallel: true,
        calls: [
          { id: "1", name: "list_dir" },
          { id: "2", name: "find_files" },
          { id: "3", name: "read_file" },
        ],
      },
      {
        parallel: false,
        calls: [{ id: "4", name: "edit_file" }],
      },
      {
        parallel: false,
        calls: [{ id: "5", name: "multi_edit" }],
      },
      {
        parallel: true,
        calls: [
          { id: "6", name: "search_code" },
          { id: "7", name: "lookup_package_api" },
          { id: "8", name: "search_docs" },
        ],
      },
      {
        parallel: false,
        calls: [{ id: "9", name: "run_command" }],
      },
      {
        parallel: true,
        calls: [
          { id: "10", name: "get_dev_server_logs" },
          { id: "11", name: "search_memory" },
        ],
      },
      {
        parallel: false,
        calls: [{ id: "12", name: "remember_fact" }],
      },
    ]);

    expect(batches.flatMap((batch) => batch.calls)).toEqual(calls);
    expect(READ_ONLY_TOOL_NAMES.has("edit_file")).toBe(false);
    expect(READ_ONLY_TOOL_NAMES.has("write_file")).toBe(false);
    expect(READ_ONLY_TOOL_NAMES.has("open_preview")).toBe(false);
  });
});

describe("buildVolatileTurnContext", () => {
  it("returns null when no active file, server URL, or touched files exist", () => {
    const context = buildVolatileTurnContext({
      activeFilePath: null,
      activeServerUrl: null,
      history: [
        buildTurn({
          role: "user",
          content: "Hello",
          toolCalls: [],
        }),
        buildTurn({
          role: "assistant",
          toolCalls: [
            {
              id: "c1",
              name: "search_code",
              argumentsJson: JSON.stringify({ query: "App" }),
              status: "completed",
            },
            {
              id: "c2",
              name: "edit_file",
              argumentsJson: JSON.stringify({ relative_path: "src/ignored-rejected.ts" }),
              status: "rejected",
            },
          ],
        }),
      ],
    });

    expect(context).toBeNull();
  });

  it("includes active file, dev server URL, and deduplicated up-to-12 touched files", () => {
    const historyCalls = Array.from({ length: 15 }, (_, index) => ({
      id: `call-${index}`,
      name: index % 3 === 0 ? "edit_file" : index % 3 === 1 ? "multi_edit" : "read_file",
      argumentsJson: JSON.stringify({ relative_path: `src/file-${index}.ts` }),
      status: "completed" as const,
    }));

    historyCalls.push({
      id: "call-duplicate",
      name: "write_file",
      argumentsJson: JSON.stringify({ relative_path: "src/file-0.ts" }),
      status: "completed",
    });

    const context = buildVolatileTurnContext({
      activeFilePath: "src/App.tsx",
      activeServerUrl: "http://localhost:5173",
      history: [buildTurn({ toolCalls: historyCalls })],
    });

    expect(context).not.toBeNull();
    expect(context).toContain("src/App.tsx");
    expect(context).toContain("http://localhost:5173");
    expect(context).toContain("src/file-0.ts");
    expect(context).toContain("src/file-14.ts");
    expect(context).not.toContain("src/file-1.ts");
    expect(context).not.toContain("src/file-2.ts");
    expect(context).not.toContain("src/file-3.ts");
  });
});

describe("compactWireMessagesIfNeeded", () => {
  it("returns messages untouched when estimated tokens are at or below 75% of contextWindow", () => {
    const messages: Array<Record<string, unknown>> = [
      { role: "system", content: "System instructions" },
      { role: "user", content: "Read files" },
      { role: "tool", tool_call_id: "t1", content: "x".repeat(900) },
    ];

    const result = compactWireMessagesIfNeeded(messages, 16384);
    expect(result).toBe(messages);
  });

  it("preserves system prompt, user/assistant messages, short tool outputs, and latest 4 tool outputs while compacting older oversized tool outputs", () => {
    const systemPrompt = `SYSTEM: ${"S".repeat(1200)}`;
    const largeTool1 = "A".repeat(800);
    const shortTool2 = "B".repeat(250);
    const largeTool3 = "C".repeat(900);
    const largeRecent4 = "D".repeat(700);
    const largeRecent5 = "E".repeat(700);
    const largeRecent6 = "F".repeat(700);
    const largeRecent7 = "G".repeat(700);

    const messages: Array<Record<string, unknown>> = [
      { role: "system", content: systemPrompt },
      { role: "user", content: "Inspect everything" },
      { role: "assistant", content: "Checking files", tool_calls: [{ id: "1" }] },
      { role: "tool", tool_call_id: "1", content: largeTool1 },
      { role: "tool", tool_call_id: "2", content: shortTool2 },
      { role: "tool", tool_call_id: "3", content: largeTool3 },
      { role: "assistant", content: "Checking more", tool_calls: [{ id: "4" }] },
      { role: "tool", tool_call_id: "4", content: largeRecent4 },
      { role: "tool", tool_call_id: "5", content: largeRecent5 },
      { role: "tool", tool_call_id: "6", content: largeRecent6 },
      { role: "tool", tool_call_id: "7", content: largeRecent7 },
    ];

    const compacted = compactWireMessagesIfNeeded(messages, 1000);

    expect(compacted).not.toBe(messages);
    expect(compacted[0]).toEqual({ role: "system", content: systemPrompt });
    expect(compacted[1]).toEqual({ role: "user", content: "Inspect everything" });
    expect(compacted[2]).toEqual({
      role: "assistant",
      content: "Checking files",
      tool_calls: [{ id: "1" }],
    });

    expect(compacted[3]).toEqual({
      role: "tool",
      tool_call_id: "1",
      content: `[Compacted earlier tool output: 800 chars] ${"A".repeat(280)}`,
    });
    expect(compacted[4]).toEqual({ role: "tool", tool_call_id: "2", content: shortTool2 });
    expect(compacted[5]).toEqual({
      role: "tool",
      tool_call_id: "3",
      content: `[Compacted earlier tool output: 900 chars] ${"C".repeat(280)}`,
    });

    expect(compacted[7]).toEqual({ role: "tool", tool_call_id: "4", content: largeRecent4 });
    expect(compacted[8]).toEqual({ role: "tool", tool_call_id: "5", content: largeRecent5 });
    expect(compacted[9]).toEqual({ role: "tool", tool_call_id: "6", content: largeRecent6 });
    expect(compacted[10]).toEqual({ role: "tool", tool_call_id: "7", content: largeRecent7 });
  });
});
