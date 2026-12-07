import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatTurn, ConversationCheckpoint, RuntimeConfig } from "../types/studio";
import {
  buildVolatileTurnContext,
  compactWireMessagesIfNeeded,
  partitionToolExecutionBatches,
  READ_ONLY_TOOL_NAMES,
  resolveDisableThinkingForIteration,
  runAgentConversationTurn,
} from "./agent";
import type { StreamChunkEvent, StreamFinishedEvent } from "./bridge";
import { createRuntimeConfigFromProfile } from "./profiles";

const bridgeMocks = vi.hoisted(() => ({
  listWorkspaceDirectory: vi.fn(),
  completeChatOnce: vi.fn(),
  isTauriEnvironment: vi.fn(() => false),
  listenToStreamChunks: vi.fn(),
  listenToStreamFinished: vi.fn(),
  streamChatCompletion: vi.fn(),
}));

vi.mock("./bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./bridge")>();
  return {
    ...actual,
    listWorkspaceDirectory: bridgeMocks.listWorkspaceDirectory,
    completeChatOnce: bridgeMocks.completeChatOnce,
    isTauriEnvironment: bridgeMocks.isTauriEnvironment,
    listenToStreamChunks: bridgeMocks.listenToStreamChunks,
    listenToStreamFinished: bridgeMocks.listenToStreamFinished,
    streamChatCompletion: bridgeMocks.streamChatCompletion,
  };
});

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

describe("runAgentConversationTurn integration", () => {
  let chunkHandler: ((payload: StreamChunkEvent) => void) | null = null;
  let finishHandler: ((payload: StreamFinishedEvent) => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    chunkHandler = null;
    finishHandler = null;
    bridgeMocks.isTauriEnvironment.mockReturnValue(false);
    bridgeMocks.listenToStreamChunks.mockImplementation(
      async (handler: (payload: StreamChunkEvent) => void) => {
        chunkHandler = handler;
        return () => {
          chunkHandler = null;
        };
      },
    );
    bridgeMocks.listenToStreamFinished.mockImplementation(
      async (handler: (payload: StreamFinishedEvent) => void) => {
        finishHandler = handler;
        return () => {
          finishHandler = null;
        };
      },
    );
    bridgeMocks.streamChatCompletion.mockImplementation(
      async (request: { requestId: string; messages: Array<Record<string, unknown>> }) => {
        chunkHandler?.({
          requestId: request.requestId,
          contentDelta: "Verified.",
          toolCallDeltas: null,
          finishReason: null,
        });
        finishHandler?.({
          requestId: request.requestId,
          cancelled: false,
          error: null,
        });
      },
    );
  });

  const listCall =
    "<function=list_dir>\n<parameter=relative_path>\n.\n</parameter>\n</function>\n</tool_call>";

  function replay(
    text: string,
    options: {
      reason?: string | null;
      cancelled?: boolean;
      error?: string;
      native?: StreamChunkEvent["toolCallDeltas"];
      backend?: RuntimeConfig["backend"];
    } = {},
  ) {
    bridgeMocks.streamChatCompletion.mockImplementationOnce(async ({ requestId }) => {
      for (const contentDelta of [text.slice(0, 3), text.slice(3)]) {
        chunkHandler?.({ requestId, contentDelta, toolCallDeltas: null, finishReason: null });
      }
      chunkHandler?.({
        requestId,
        contentDelta: null,
        toolCallDeltas: options.native ?? null,
        finishReason: options.reason === undefined ? "stop" : options.reason,
      });
      finishHandler?.({
        requestId,
        cancelled: options.cancelled ?? false,
        error: options.error ?? null,
      });
    });
    const onAssistantUpdate = vi.fn();
    const result = runAgentConversationTurn({
      history: [buildTurn({ role: "user", content: "List files" })],
      runtimeConfig: {
        ...createRuntimeConfigFromProfile("mlx-local-server"),
        backend: options.backend ?? "mlx",
      },
      activePlaybooks: [],
      projectStack: null,
      approvalMode: "ask",
      callbacks: {
        onAssistantUpdate,
        onMoodChange: vi.fn(),
        onRequestApproval: vi.fn(),
        onWorkspaceMutated: vi.fn(),
        onOpenPreviewUrl: vi.fn(),
        onStreamIdAssigned: vi.fn(),
      },
    });
    return { result, onAssistantUpdate };
  }

  it.each([listCall, `<tool_call>\n${listCall}`])(
    "recovers a whole MLX list call: %s",
    async (text) => {
      bridgeMocks.listWorkspaceDirectory.mockResolvedValue(["README.md"]);
      const { result, onAssistantUpdate } = replay(text);
      const { content, toolCalls } = await result;
      expect(bridgeMocks.listWorkspaceDirectory).toHaveBeenCalledExactlyOnceWith(".");
      expect(content).toBe("Verified.");
      expect(toolCalls).toHaveLength(1);
      const { id } = toolCalls[0];
      expect(bridgeMocks.streamChatCompletion.mock.calls[1][0].messages.slice(-2)).toEqual([
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id,
              type: "function",
              function: { name: "list_dir", arguments: '{"relative_path":"."}' },
            },
          ],
        },
        { role: "tool", tool_call_id: id, content: "README.md" },
      ]);
      expect(onAssistantUpdate.mock.calls.every(([content]) => !content.includes("<"))).toBe(true);
    },
  );

  const native = [
    {
      index: 0,
      id: "native",
      function: { name: "list_dir", arguments: '{"relative_path":"native"}' },
    },
  ];

  it("prefers the native call when MLX emits both forms", async () => {
    bridgeMocks.listWorkspaceDirectory.mockResolvedValue(["README.md"]);
    const turn = await replay(listCall, { native, reason: "tool_calls" }).result;
    expect(bridgeMocks.listWorkspaceDirectory).toHaveBeenCalledExactlyOnceWith("native");
    expect(turn.content).toBe("Verified.");
    expect(turn.toolCalls.map(({ id }) => id)).toEqual(["native"]);
  });

  it.each([
    `Example:\n${listCall}`,
    `${listCall}\nThat's the syntax.`,
    `\`\`\`xml\n${listCall}\n\`\`\``,
    listCall.replace("</tool_call>", ""),
    `${listCall}\n${listCall}`,
    listCall.replace("list_dir", "unadvertised"),
    listCall.replace("list_dir", "run_command").replace("relative_path", "command"),
    listCall.replace("relative_path", "constructor"),
    listCall.replace("</function>", "<parameter=relative_path>src</parameter></function>"),
    listCall
      .replace("list_dir", "read_file")
      .replace("relative_path", "start_line")
      .replace(".", "1"),
    listCall.replace("list_dir", "get_dev_server_logs").replace("relative_path", "max_lines"),
  ])("leaves non-call or unsafe text untouched: %s", async (text) => {
    const turn = await replay(text).result;
    expect(turn).toEqual({ content: text, toolCalls: [] });
    expect(bridgeMocks.streamChatCompletion).toHaveBeenCalledTimes(1);
  });

  it.each([
    { reason: "length" },
    { reason: null },
    { cancelled: true },
    { backend: "ollama" as const },
  ])("does not recover text for %j", async (options) => {
    expect((await replay(listCall, options).result).toolCalls).toEqual([]);
    expect(bridgeMocks.listWorkspaceDirectory).not.toHaveBeenCalled();
  });

  it("does not dispatch on a transport error after a stop chunk", async () => {
    await expect(replay(listCall, { error: "interrupted" }).result).rejects.toThrow("interrupted");
    expect(bridgeMocks.listWorkspaceDirectory).not.toHaveBeenCalled();
  });

  it.each(["length", null])("does not dispatch partial MLX native calls on %s", async (reason) => {
    const turn = await replay(listCall, { native, reason }).result;
    expect(turn.toolCalls).toEqual([]);
    expect(bridgeMocks.listWorkspaceDirectory).not.toHaveBeenCalled();
  });

  it("includes existing checkpoint messages and volatile working context without auto-compacting below threshold", async () => {
    const checkpoint: ConversationCheckpoint = {
      summary: "## Current Goal\n- Keep KV cache prefix stable",
      compactedTurnCount: 4,
      compactedThroughTurnId: "t-old",
      updatedAt: "2026-12-06T00:00:00.000Z",
    };
    const onCheckpointUpdated = vi.fn();

    const result = await runAgentConversationTurn({
      history: [
        buildTurn({
          id: "t-old",
          role: "user",
          content: "Old turn already covered by checkpoint",
        }),
        buildTurn({
          id: "t-new",
          role: "user",
          content: "Update the footer layout",
        }),
      ],
      runtimeConfig: buildConfig({ contextWindow: 32768 }),
      activePlaybooks: ["clean-code"],
      projectStack: null,
      approvalMode: "ask",
      checkpoint,
      activeFilePath: "src/App.tsx",
      activeServerUrl: "http://localhost:5173",
      callbacks: {
        onAssistantUpdate: vi.fn(),
        onMoodChange: vi.fn(),
        onRequestApproval: vi.fn(async () => true),
        onWorkspaceMutated: vi.fn(),
        onOpenPreviewUrl: vi.fn(),
        onStreamIdAssigned: vi.fn(),
        onCheckpointUpdated,
      },
    });

    expect(result.content).toBe("Verified.");
    expect(onCheckpointUpdated).not.toHaveBeenCalled();
    expect(bridgeMocks.completeChatOnce).not.toHaveBeenCalled();

    const sentRequest = bridgeMocks.streamChatCompletion.mock.calls[0]?.[0] as {
      messages: Array<Record<string, unknown>>;
    };
    expect(sentRequest.messages[0]?.role).toBe("system");
    expect(String(sentRequest.messages[1]?.content)).toContain(
      "[Working Context Checkpoint — summarizes earlier 4 turns]",
    );
    expect(String(sentRequest.messages[1]?.content)).toContain("Keep KV cache prefix stable");
    expect(sentRequest.messages[2]?.role).toBe("assistant");
    expect(sentRequest.messages).toHaveLength(4);
    expect(String(sentRequest.messages[3]?.content)).toContain("Update the footer layout");
    expect(String(sentRequest.messages[3]?.content)).toContain("[Working Context]");
    expect(String(sentRequest.messages[3]?.content)).toContain("src/App.tsx");
    expect(String(sentRequest.messages[3]?.content)).toContain("http://localhost:5173");
  });

  it("auto-compacts via completeChatOnce in Tauri when usage crosses threshold and forwards updated checkpoint", async () => {
    bridgeMocks.isTauriEnvironment.mockReturnValue(true);
    bridgeMocks.completeChatOnce.mockResolvedValue(
      [
        "## Current Goal",
        "- Implement contextual memory compaction",
        "## Decisions & Architecture",
        "- Use KV-cache-friendly checkpoint pairs",
        "## Files Read & Modified",
        "- src/lib/agent.ts",
      ].join("\n"),
    );

    const onCheckpointUpdated = vi.fn();
    const longBody = "Details ".repeat(260);
    const history: ChatTurn[] = [
      buildTurn({ id: "t1", role: "user", content: `Task 1: ${longBody}` }),
      buildTurn({ id: "t2", role: "assistant", content: `Done 1: ${longBody}` }),
      buildTurn({ id: "t3", role: "user", content: `Task 2: ${longBody}` }),
      buildTurn({ id: "t4", role: "assistant", content: `Done 2: ${longBody}` }),
      buildTurn({ id: "t5", role: "user", content: "Recent question" }),
      buildTurn({ id: "t6", role: "assistant", content: "Recent answer" }),
      buildTurn({ id: "t7", role: "user", content: "Latest follow-up" }),
    ];

    await runAgentConversationTurn({
      history,
      runtimeConfig: buildConfig({ contextWindow: 1500 }),
      activePlaybooks: ["clean-code"],
      projectStack: null,
      approvalMode: "ask",
      checkpoint: null,
      callbacks: {
        onAssistantUpdate: vi.fn(),
        onMoodChange: vi.fn(),
        onRequestApproval: vi.fn(async () => true),
        onWorkspaceMutated: vi.fn(),
        onOpenPreviewUrl: vi.fn(),
        onStreamIdAssigned: vi.fn(),
        onCheckpointUpdated,
      },
    });

    expect(bridgeMocks.completeChatOnce).toHaveBeenCalledTimes(1);
    const compactRequest = bridgeMocks.completeChatOnce.mock.calls[0]?.[0] as {
      temperature: number;
      maxTokens: number;
      disableThinking: boolean;
    };
    expect(compactRequest.temperature).toBe(0.1);
    expect(compactRequest.maxTokens).toBe(900);
    expect(compactRequest.disableThinking).toBe(true);

    expect(onCheckpointUpdated).toHaveBeenCalledTimes(1);
    const emittedCheckpoint = onCheckpointUpdated.mock.calls[0]?.[0] as ConversationCheckpoint;
    expect(emittedCheckpoint.compactedTurnCount).toBe(3);
    expect(emittedCheckpoint.compactedThroughTurnId).toBe("t3");
    expect(emittedCheckpoint.summary).toContain("Implement contextual memory compaction");

    const sentRequest = bridgeMocks.streamChatCompletion.mock.calls[0]?.[0] as {
      messages: Array<Record<string, unknown>>;
    };
    expect(String(sentRequest.messages[1]?.content)).toContain(
      "[Working Context Checkpoint — summarizes earlier 3 turns]",
    );
    expect(String(sentRequest.messages[1]?.content)).toContain(
      "Implement contextual memory compaction",
    );
  });
});
