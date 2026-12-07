import type {
  ApprovalMode,
  ChatTurn,
  ConversationCheckpoint,
  FileEditOperation,
  LiveStreamStatus,
  MascotMood,
  MemoryCategory,
  MemoryScope,
  MemorySnapshot,
  PendingApproval,
  PlaybookId,
  ProjectStackReport,
  RuntimeConfig,
  ToolCallRecord,
} from "../types/studio";
import {
  applyWorkspaceEdit,
  applyWorkspaceMultiEdit,
  assessCommandSafety,
  completeChatOnce,
  deleteMemory,
  findWorkspaceFiles,
  getDevServerLogs,
  isTauriEnvironment,
  listWorkspaceDirectory,
  listenToStreamChunks,
  listenToStreamFinished,
  lookupPackageApi,
  previewWorkspaceEdit,
  previewWorkspaceMultiEdit,
  previewWorkspaceWrite,
  readWorkspaceFile,
  runQuickDiagnostics,
  runWorkspaceCommand,
  saveMemory,
  searchMemories,
  searchWorkspaceCode,
  streamChatCompletion,
  writeWorkspaceFile,
} from "./bridge";
import {
  buildContextWireMessages,
  compactConversationTurns,
  computeContextUsageMetrics,
} from "./context";
import { formatLocalWebDocsResults, searchLocalWebDocs } from "./knowledge";
import { composeSystemPrompt } from "./playbooks";

export const AGENT_TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "list_dir",
      description: "List files and subdirs in directory.",
      parameters: {
        type: "object",
        properties: {
          relative_path: {
            type: "string",
            description: "Relative dir path; omit for root.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "find_files",
      description: "Find files by glob or substring.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          max_results: { type: "integer" },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read file contents with line numbers.",
      parameters: {
        type: "object",
        properties: {
          relative_path: { type: "string" },
          start_line: { type: "integer" },
          end_line: { type: "integer" },
        },
        required: ["relative_path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_code",
      description: "Search source files for literal text.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
          case_sensitive: { type: "boolean" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "lookup_package_api",
      description: "Inspect installed package version and TS APIs.",
      parameters: {
        type: "object",
        properties: {
          package_name: { type: "string" },
          symbol_query: { type: "string" },
        },
        required: ["package_name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_docs",
      description: "Search built-in framework/web doc recipes.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description: "Surgical search-and-replace edit in a file.",
      parameters: {
        type: "object",
        properties: {
          relative_path: { type: "string" },
          target_text: { type: "string" },
          replacement_text: { type: "string" },
        },
        required: ["relative_path", "target_text", "replacement_text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "multi_edit",
      description: "Sequential search-and-replace edits in one file.",
      parameters: {
        type: "object",
        properties: {
          relative_path: { type: "string" },
          edits: {
            type: "array",
            items: {
              type: "object",
              properties: {
                target_text: { type: "string" },
                replacement_text: { type: "string" },
              },
              required: ["target_text", "replacement_text"],
            },
          },
        },
        required: ["relative_path", "edits"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or overwrite a workspace file.",
      parameters: {
        type: "object",
        properties: {
          relative_path: { type: "string" },
          content: { type: "string" },
        },
        required: ["relative_path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description: "Run shell command (tests, lint, build).",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string" },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_dev_server_logs",
      description: "Read recent logs from running dev servers.",
      parameters: {
        type: "object",
        properties: {
          server_id: { type: "string" },
          max_lines: { type: "integer" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "open_preview",
      description: "Open localhost URL in preview pane.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "Localhost URL (http://localhost:3000)." },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "remember_fact",
      description: "Save project/user convention (no secrets).",
      parameters: {
        type: "object",
        properties: {
          scope: { type: "string", enum: ["project", "global"] },
          category: {
            type: "string",
            enum: ["architecture", "convention", "preference", "command", "gotcha"],
          },
          content: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
        },
        required: ["scope", "category", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "forget_memory",
      description: "Delete saved memory by ID and scope.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string" },
          scope: { type: "string", enum: ["project", "global"] },
        },
        required: ["id", "scope"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_memory",
      description: "Search project and global memories.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
        },
        required: ["query"],
      },
    },
  },
];

export const READ_ONLY_TOOL_NAMES = new Set([
  "list_dir",
  "find_files",
  "read_file",
  "search_code",
  "lookup_package_api",
  "search_docs",
  "get_dev_server_logs",
  "search_memory",
]);

const FILE_TOUCH_TOOL_NAMES = new Set(["read_file", "edit_file", "multi_edit", "write_file"]);
const VALID_MEMORY_CATEGORIES = new Set<MemoryCategory>([
  "architecture",
  "convention",
  "preference",
  "command",
  "gotcha",
]);

export function resolveDisableThinkingForIteration(
  config: RuntimeConfig,
  iteration: number,
): boolean {
  if (config.adaptiveThinking) {
    return iteration > 0;
  }
  return config.disableThinking;
}

export function partitionToolExecutionBatches<T extends { name: string }>(
  calls: T[],
): Array<{ parallel: boolean; calls: T[] }> {
  const batches: Array<{ parallel: boolean; calls: T[] }> = [];

  for (const call of calls) {
    const isReadOnly = READ_ONLY_TOOL_NAMES.has(call.name);
    if (isReadOnly) {
      const previousBatch = batches[batches.length - 1];
      if (previousBatch?.parallel) {
        previousBatch.calls.push(call);
      } else {
        batches.push({ parallel: true, calls: [call] });
      }
    } else {
      batches.push({ parallel: false, calls: [call] });
    }
  }

  return batches;
}

export function buildVolatileTurnContext(params: {
  activeFilePath?: string | null;
  activeServerUrl?: string | null;
  history: ChatTurn[];
}): string | null {
  const { activeFilePath, activeServerUrl, history } = params;

  const touchedFiles: string[] = [];
  const seenFiles = new Set<string>();

  for (const turn of history) {
    for (const toolCall of turn.toolCalls) {
      if (!FILE_TOUCH_TOOL_NAMES.has(toolCall.name)) {
        continue;
      }
      if (toolCall.status === "rejected" || toolCall.status === "error") {
        continue;
      }
      const args = safeParseJson(toolCall.argumentsJson);
      const relativePath = typeof args.relative_path === "string" ? args.relative_path.trim() : "";
      if (!relativePath) {
        continue;
      }
      if (seenFiles.has(relativePath)) {
        const existingIndex = touchedFiles.indexOf(relativePath);
        if (existingIndex !== -1) {
          touchedFiles.splice(existingIndex, 1);
        }
      } else {
        seenFiles.add(relativePath);
      }
      touchedFiles.push(relativePath);
    }
  }

  const recentTouchedFiles = touchedFiles.slice(-12);
  const lines: string[] = [];

  if (activeFilePath?.trim()) {
    lines.push(`Active file in viewer: ${activeFilePath.trim()}`);
  }
  if (activeServerUrl?.trim()) {
    lines.push(`Running dev server: ${activeServerUrl.trim()}`);
  }
  if (recentTouchedFiles.length > 0) {
    lines.push(`Previously touched files: ${recentTouchedFiles.join(", ")}`);
  }

  if (lines.length === 0) {
    return null;
  }

  return `[Session context]\n${lines.join("\n")}`;
}

export function compactWireMessagesIfNeeded(
  messages: Array<Record<string, unknown>>,
  contextWindow: number,
): Array<Record<string, unknown>> {
  const totalChars = messages.reduce((sum, message) => sum + JSON.stringify(message).length, 0);
  const estimatedTokens = Math.ceil(totalChars / 3.8);
  const threshold = Math.floor(contextWindow * 0.75);

  if (estimatedTokens <= threshold) {
    return messages;
  }

  const toolMessageIndices: number[] = [];
  for (let index = 1; index < messages.length; index++) {
    if (messages[index]?.role === "tool") {
      toolMessageIndices.push(index);
    }
  }
  const protectedToolIndices = new Set(toolMessageIndices.slice(-4));

  return messages.map((message, index) => {
    if (index === 0 || message.role !== "tool" || protectedToolIndices.has(index)) {
      return message;
    }
    const content = typeof message.content === "string" ? message.content : "";
    if (content.length <= 600) {
      return message;
    }
    return {
      ...message,
      content: `[Compacted earlier tool output: ${content.length} chars] ${content.slice(0, 280)}`,
    };
  });
}

interface AccumulatedToolCall {
  id: string;
  name: string;
  argumentsText: string;
}

// MLX may stream Qwen's tool syntax as ordinary text, sometimes dropping the
// opening <tool_call>. Accept one complete read-only call, never embedded markup.
function parseMlxTextTool(content: string): AccumulatedToolCall | null {
  const match =
    /^(?:<tool_call>\s*)?<function=(\w+)>([\s\S]*?)<\/function>\s*<\/tool_call>\s*$/.exec(content);
  if (!match) return null;
  const [, name, body] = match;
  const tool = AGENT_TOOL_DEFINITIONS.find((entry) => entry.function.name === name);
  if (!tool || !READ_ONLY_TOOL_NAMES.has(name)) return null;

  const { properties, required } = tool.function.parameters;
  const args = new Map<string, string | number | boolean>();
  const parameter = /<parameter=(\w+)>([^<>`]+)<\/parameter>\s*/y;
  const params = body.trim();
  while (parameter.lastIndex < params.length) {
    const field = parameter.exec(params);
    if (!field) return null;
    const [, key, raw] = field;
    const value = raw.trim();
    if (!value || args.has(key) || !Object.hasOwn(properties, key)) return null;
    const schema = properties[key as keyof typeof properties];
    if (
      schema?.type === "integer" &&
      /^-?\d+$/.test(value) &&
      Number.isSafeInteger(Number(value))
    ) {
      args.set(key, Number(value));
    } else if (schema?.type === "boolean" && /^(true|false)$/.test(value)) {
      args.set(key, value === "true");
    } else if (schema?.type === "string") {
      args.set(key, value);
    } else return null;
  }
  if (required?.some((key) => !args.has(key))) return null;
  return { id: crypto.randomUUID(), name, argumentsText: JSON.stringify(Object.fromEntries(args)) };
}

export interface AgentTurnCallbacks {
  onAssistantUpdate: (content: string, toolCalls: ToolCallRecord[]) => void;
  onMoodChange: (mood: MascotMood) => void;
  onRequestApproval: (approval: Omit<PendingApproval, "resolve">) => Promise<boolean>;
  onWorkspaceMutated: () => void;
  onMemoriesMutated?: () => void;
  onOpenPreviewUrl: (url: string) => void;
  onStreamIdAssigned: (requestId: string | null) => void;
  onCheckpointUpdated?: (checkpoint: ConversationCheckpoint) => void;
  onStreamStatus?: (status: LiveStreamStatus | null) => void;
  onActivityLog?: (line: string) => void;
}

const MAX_AGENT_ITERATIONS = 16;

export async function runAgentConversationTurn(params: {
  history: ChatTurn[];
  runtimeConfig: RuntimeConfig;
  activePlaybooks: PlaybookId[];
  projectStack: ProjectStackReport | null;
  approvalMode: ApprovalMode;
  memories?: MemorySnapshot | null;
  checkpoint?: ConversationCheckpoint | null;
  activeFilePath?: string | null;
  activeServerUrl?: string | null;
  callbacks: AgentTurnCallbacks;
}): Promise<{ content: string; toolCalls: ToolCallRecord[] }> {
  const {
    history,
    runtimeConfig,
    activePlaybooks,
    projectStack,
    approvalMode,
    memories,
    checkpoint,
    activeFilePath,
    activeServerUrl,
    callbacks,
  } = params;

  const systemPrompt = composeSystemPrompt(activePlaybooks, projectStack, memories);
  let activeCheckpoint = checkpoint ?? null;

  const usage = computeContextUsageMetrics({
    systemPrompt,
    turns: history,
    checkpoint: activeCheckpoint,
    contextWindow: runtimeConfig.contextWindow,
  });

  if (usage.shouldAutoCompact) {
    const nextCheckpoint = await compactConversationTurns({
      turns: history,
      previousCheckpoint: activeCheckpoint,
      summarizeWithLlm: async (messages) =>
        isTauriEnvironment()
          ? await completeChatOnce({
              baseUrl: runtimeConfig.baseUrl,
              backend: runtimeConfig.backend,
              model: runtimeConfig.model,
              temperature: 0.1,
              contextWindow: runtimeConfig.contextWindow,
              maxTokens: 900,
              disableThinking: true,
              messages,
            })
          : null,
    });

    if (nextCheckpoint) {
      activeCheckpoint = nextCheckpoint;
      callbacks.onCheckpointUpdated?.(nextCheckpoint);
    }
  }

  const wireMessages = buildContextWireMessages({
    systemPrompt,
    turns: history,
    checkpoint: activeCheckpoint,
    activeFilePath,
    activeServerUrl,
  });

  let combinedContent = "";
  const allToolRecords: ToolCallRecord[] = [];
  const turnStartedAt = Date.now();

  try {
    for (let iteration = 0; iteration < MAX_AGENT_ITERATIONS; iteration++) {
      callbacks.onMoodChange("brewing");

      const compactedMessages = compactWireMessagesIfNeeded(
        wireMessages,
        runtimeConfig.contextWindow,
      );
      const iterationDisableThinking = resolveDisableThinkingForIteration(runtimeConfig, iteration);
      let chunkCount = 0;
      let reasoningBuffer = "";

      callbacks.onStreamStatus?.({
        iteration: iteration + 1,
        phase: "prefilling",
        detail: "Sending prompt & prefilling context...",
        startedAt: turnStartedAt,
        chunkCount: 0,
        activeToolNames: [],
        reasoningSnippet: null,
      });
      callbacks.onActivityLog?.(
        `Iteration ${iteration + 1}: waiting for ${runtimeConfig.model} (thinking ${iterationDisableThinking ? "off" : "on"})...`,
      );

      const streamOutcome = await executeSingleStreamRound({
        runtimeConfig,
        disableThinking: iterationDisableThinking,
        messages: compactedMessages,
        onReasoningDelta: (delta) => {
          chunkCount += 1;
          reasoningBuffer = (reasoningBuffer + delta).replace(/\s+/g, " ").trimStart();
          if (reasoningBuffer.length > 300) {
            reasoningBuffer = reasoningBuffer.slice(-300);
          }
          const reasoningSnippet =
            reasoningBuffer.length > 140
              ? `…${reasoningBuffer.slice(-139).trimStart()}`
              : reasoningBuffer || null;
          callbacks.onStreamStatus?.({
            iteration: iteration + 1,
            phase: "thinking",
            detail: "Model is thinking...",
            startedAt: turnStartedAt,
            chunkCount,
            activeToolNames: [],
            reasoningSnippet,
          });
        },
        onToolCallDelta: (toolNames) => {
          chunkCount += 1;
          callbacks.onStreamStatus?.({
            iteration: iteration + 1,
            phase: "tool_call",
            detail:
              toolNames.length > 0
                ? `Preparing tool: ${toolNames.join(", ")}...`
                : "Preparing tool call...",
            startedAt: turnStartedAt,
            chunkCount,
            activeToolNames: toolNames,
            reasoningSnippet: null,
          });
        },
        onContentDelta: (delta) => {
          chunkCount += 1;
          combinedContent += delta;
          callbacks.onStreamStatus?.({
            iteration: iteration + 1,
            phase: "streaming",
            detail: "Streaming response...",
            startedAt: turnStartedAt,
            chunkCount,
            activeToolNames: [],
            reasoningSnippet: null,
          });
          callbacks.onAssistantUpdate(combinedContent, [...allToolRecords]);
        },
        onStreamIdAssigned: callbacks.onStreamIdAssigned,
      });

      if (streamOutcome.error) {
        callbacks.onActivityLog?.(
          `Iteration ${iteration + 1}: stream error — ${streamOutcome.error}`,
        );
        callbacks.onMoodChange("error");
        throw new Error(streamOutcome.error);
      }

      if (streamOutcome.cancelled || streamOutcome.toolCalls.length === 0) {
        callbacks.onActivityLog?.(
          streamOutcome.cancelled
            ? `Iteration ${iteration + 1}: stream cancelled.`
            : `Iteration ${iteration + 1}: completed response (${chunkCount} chunks).`,
        );
        callbacks.onMoodChange("happy");
        return { content: combinedContent, toolCalls: allToolRecords };
      }

      wireMessages.push({
        role: "assistant",
        content: streamOutcome.roundContent || null,
        tool_calls: streamOutcome.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: {
            name: call.name,
            arguments: call.argumentsText,
          },
        })),
      });

      const batches = partitionToolExecutionBatches(streamOutcome.toolCalls);
      for (const batch of batches) {
        const batchItems = batch.calls.map((toolCall) => {
          const record: ToolCallRecord = {
            id: toolCall.id,
            name: toolCall.name,
            argumentsJson: toolCall.argumentsText,
            status: "running",
          };
          allToolRecords.push(record);
          return { toolCall, record };
        });

        const batchNames = batch.calls.map((call) => call.name);
        callbacks.onStreamStatus?.({
          iteration: iteration + 1,
          phase: "running_tools",
          detail: `Running ${batchNames.join(", ")}...`,
          startedAt: turnStartedAt,
          chunkCount,
          activeToolNames: batchNames,
          reasoningSnippet: null,
        });
        callbacks.onActivityLog?.(
          `Iteration ${iteration + 1}: running ${batch.parallel ? "parallel " : ""}${batchNames.join(", ")}`,
        );

        callbacks.onAssistantUpdate(combinedContent, [...allToolRecords]);

        if (batch.parallel) {
          const outputs = await Promise.all(
            batchItems.map(async ({ toolCall, record }) => {
              const output = await executeToolWithGuardrails({
                record,
                approvalMode,
                projectStack,
                runtimeConfig,
                callbacks,
              });
              callbacks.onAssistantUpdate(combinedContent, [...allToolRecords]);
              return { toolCallId: toolCall.id, output };
            }),
          );

          for (const result of outputs) {
            wireMessages.push({
              role: "tool",
              tool_call_id: result.toolCallId,
              content: result.output,
            });
          }
        } else {
          for (const { toolCall, record } of batchItems) {
            const executionOutput = await executeToolWithGuardrails({
              record,
              approvalMode,
              projectStack,
              runtimeConfig,
              callbacks,
            });
            callbacks.onAssistantUpdate(combinedContent, [...allToolRecords]);
            wireMessages.push({
              role: "tool",
              tool_call_id: toolCall.id,
              content: executionOutput,
            });
          }
        }
      }
    }

    callbacks.onMoodChange("happy");
    return { content: combinedContent, toolCalls: allToolRecords };
  } finally {
    callbacks.onStreamStatus?.(null);
  }
}

async function executeSingleStreamRound(params: {
  runtimeConfig: RuntimeConfig;
  disableThinking: boolean;
  messages: Array<Record<string, unknown>>;
  onReasoningDelta?: (delta: string) => void;
  onToolCallDelta?: (toolNames: string[]) => void;
  onContentDelta: (delta: string) => void;
  onStreamIdAssigned: (requestId: string | null) => void;
}): Promise<{
  roundContent: string;
  toolCalls: AccumulatedToolCall[];
  cancelled: boolean;
  error: string | null;
}> {
  const {
    runtimeConfig,
    disableThinking,
    messages,
    onReasoningDelta,
    onToolCallDelta,
    onContentDelta,
    onStreamIdAssigned,
  } = params;
  const requestId = crypto.randomUUID();
  onStreamIdAssigned(requestId);

  let roundContent = "";
  const isMlxQwen = runtimeConfig.backend === "mlx" && /qwen/i.test(runtimeConfig.model);
  let holdText = isMlxQwen;
  let finishReason: string | null = null;
  const toolCallByIndex = new Map<number, AccumulatedToolCall>();

  return new Promise((resolve) => {
    let settled = false;
    let unlistenChunk: (() => void) | null = null;
    let unlistenFinish: (() => void) | null = null;

    const finalize = (cancelled: boolean, error: string | null) => {
      if (settled) {
        return;
      }
      settled = true;
      unlistenChunk?.();
      unlistenFinish?.();
      onStreamIdAssigned(null);
      // The native bridge also emits a finished event on EOF without a finish reason.
      const complete = finishReason === "stop" || finishReason === "tool_calls";
      const orderedTools = Array.from(toolCallByIndex.entries())
        .sort(([left], [right]) => left - right)
        .map(([, value]) => value);
      if (holdText && roundContent) {
        const recovered =
          !cancelled && !error && complete && (finishReason === "stop" || orderedTools.length > 0)
            ? parseMlxTextTool(roundContent)
            : null;
        if (recovered) {
          if (orderedTools.length === 0) orderedTools.push(recovered);
          roundContent = "";
        } else {
          onContentDelta(roundContent);
        }
      }
      resolve({
        roundContent,
        toolCalls: isMlxQwen && !complete ? [] : orderedTools,
        cancelled,
        error,
      });
    };

    Promise.all([
      listenToStreamChunks((payload) => {
        if (payload.requestId !== requestId) {
          return;
        }
        if (
          payload.finishReason ||
          payload.contentDelta ||
          payload.toolCallDeltas?.length ||
          payload.reasoningDelta
        ) {
          finishReason = payload.finishReason;
        }
        if (payload.reasoningDelta) {
          onReasoningDelta?.(payload.reasoningDelta);
        }
        if (payload.contentDelta) {
          roundContent += payload.contentDelta;
          if (!holdText) {
            onContentDelta(payload.contentDelta);
          } else if (
            !["<tool_call>", "<function="].some(
              (tag) => tag.startsWith(roundContent) || roundContent.startsWith(tag),
            )
          ) {
            holdText = false;
            onContentDelta(roundContent);
          }
        }
        if (payload.toolCallDeltas) {
          for (const delta of payload.toolCallDeltas) {
            const index = delta.index ?? 0;
            const existing = toolCallByIndex.get(index) ?? {
              id: delta.id ?? `call_${index}_${Date.now()}`,
              name: "",
              argumentsText: "",
            };
            if (delta.id) {
              existing.id = delta.id;
            }
            if (delta.function?.name) {
              existing.name += delta.function.name;
            }
            if (delta.function?.arguments) {
              existing.argumentsText += delta.function.arguments;
            }
            toolCallByIndex.set(index, existing);
          }
          const activeToolNames = Array.from(toolCallByIndex.entries())
            .sort(([left], [right]) => left - right)
            .map(([, value]) => value.name.trim())
            .filter((name) => name.length > 0);
          onToolCallDelta?.(activeToolNames);
        }
      }),
      listenToStreamFinished((payload) => {
        if (payload.requestId !== requestId) {
          return;
        }
        finalize(payload.cancelled, payload.error);
      }),
    ])
      .then(([chunkUnlisten, finishUnlisten]) => {
        unlistenChunk = chunkUnlisten;
        unlistenFinish = finishUnlisten;
        return streamChatCompletion({
          requestId,
          baseUrl: runtimeConfig.baseUrl,
          backend: runtimeConfig.backend,
          model: runtimeConfig.model,
          temperature: runtimeConfig.temperature,
          contextWindow: runtimeConfig.contextWindow,
          maxTokens: runtimeConfig.maxTokens,
          disableThinking,
          messages,
          tools: AGENT_TOOL_DEFINITIONS,
        });
      })
      .catch((err) => {
        finalize(false, err instanceof Error ? err.message : String(err));
      });
  });
}

async function appendAutoDiagnostics(
  baseOutput: string,
  relativePath: string,
  enabled: boolean,
): Promise<string> {
  if (!enabled) {
    return baseOutput;
  }
  try {
    const diagnostics = await runQuickDiagnostics([relativePath]);
    const trimmed = diagnostics.trim();
    if (!trimmed) {
      return baseOutput;
    }
    return `${baseOutput}\n\nDiagnostics:\n${trimmed}`;
  } catch {
    return baseOutput;
  }
}

async function executeToolWithGuardrails(params: {
  record: ToolCallRecord;
  approvalMode: ApprovalMode;
  projectStack: ProjectStackReport | null;
  runtimeConfig: RuntimeConfig;
  callbacks: AgentTurnCallbacks;
}): Promise<string> {
  const { record, approvalMode, projectStack, runtimeConfig, callbacks } = params;
  const parsedArgs = safeParseJson(record.argumentsJson);

  try {
    switch (record.name) {
      case "list_dir": {
        const items = await listWorkspaceDirectory(
          typeof parsedArgs.relative_path === "string" ? parsedArgs.relative_path : undefined,
        );
        record.status = "completed";
        record.output = items.join("\n") || "(empty directory)";
        return record.output;
      }
      case "find_files": {
        const pattern = String(parsedArgs.pattern ?? "");
        const maxResults =
          typeof parsedArgs.max_results === "number" ? parsedArgs.max_results : undefined;
        const matches = await findWorkspaceFiles(pattern, maxResults);
        record.status = "completed";
        record.output = matches.join("\n") || `No files matched "${pattern}".`;
        return record.output;
      }
      case "read_file": {
        const relativePath = String(parsedArgs.relative_path ?? "");
        const startLine =
          typeof parsedArgs.start_line === "number" ? parsedArgs.start_line : undefined;
        const endLine = typeof parsedArgs.end_line === "number" ? parsedArgs.end_line : undefined;
        const content = await readWorkspaceFile(relativePath, startLine, endLine);
        record.status = "completed";
        record.output = content;
        return content;
      }
      case "search_code": {
        const query = String(parsedArgs.query ?? "");
        const caseSensitive = Boolean(parsedArgs.case_sensitive);
        const matches = await searchWorkspaceCode(query, caseSensitive);
        const formatted =
          matches.length === 0
            ? `No matches found for "${query}".`
            : matches
                .map((match) => `${match.relativePath}:${match.lineNumber}: ${match.lineText}`)
                .join("\n");
        record.status = "completed";
        record.output = formatted;
        return formatted;
      }
      case "lookup_package_api": {
        const packageName = String(parsedArgs.package_name ?? "");
        const symbolQuery =
          typeof parsedArgs.symbol_query === "string" ? parsedArgs.symbol_query : undefined;
        const apiDetails = await lookupPackageApi(packageName, symbolQuery);
        record.status = "completed";
        record.output = apiDetails;
        return apiDetails;
      }
      case "search_docs": {
        const query = String(parsedArgs.query ?? "");
        const entries = searchLocalWebDocs(query, projectStack);
        const formatted = formatLocalWebDocsResults(entries);
        record.status = "completed";
        record.output = formatted;
        return formatted;
      }
      case "edit_file": {
        callbacks.onMoodChange("editing");
        const relativePath = String(parsedArgs.relative_path ?? "");
        const targetText = String(parsedArgs.target_text ?? "");
        const replacementText = String(parsedArgs.replacement_text ?? "");
        const preview = await previewWorkspaceEdit(relativePath, targetText, replacementText);
        record.unifiedDiff = preview.unifiedDiff;

        if (approvalMode === "ask") {
          record.status = "pending";
          const approved = await callbacks.onRequestApproval({
            toolCallId: record.id,
            toolName: record.name,
            summary: `Edit ${relativePath}`,
            unifiedDiff: preview.unifiedDiff,
          });
          if (!approved) {
            record.status = "rejected";
            record.output = "User rejected this file edit.";
            return record.output;
          }
        }

        const result = await applyWorkspaceEdit(relativePath, targetText, replacementText);
        record.status = "completed";
        record.snapshotId = result.snapshotId;
        record.unifiedDiff = result.unifiedDiff;
        callbacks.onWorkspaceMutated();
        record.output = await appendAutoDiagnostics(
          `Applied edit to ${relativePath}`,
          relativePath,
          runtimeConfig.autoDiagnostics,
        );
        return record.output;
      }
      case "multi_edit": {
        callbacks.onMoodChange("editing");
        const relativePath = String(parsedArgs.relative_path ?? "");
        const rawEdits = Array.isArray(parsedArgs.edits) ? parsedArgs.edits : [];
        const edits: FileEditOperation[] = rawEdits
          .filter(
            (item): item is Record<string, unknown> => typeof item === "object" && item !== null,
          )
          .map((item) => ({
            targetText: String(item.target_text ?? ""),
            replacementText: String(item.replacement_text ?? ""),
          }));
        if (edits.length === 0) {
          throw new Error("multi_edit requires at least one edit operation.");
        }

        const preview = await previewWorkspaceMultiEdit(relativePath, edits);
        record.unifiedDiff = preview.unifiedDiff;

        if (approvalMode === "ask") {
          record.status = "pending";
          const approved = await callbacks.onRequestApproval({
            toolCallId: record.id,
            toolName: record.name,
            summary: `Multi-edit ${relativePath} (${edits.length} edits)`,
            unifiedDiff: preview.unifiedDiff,
          });
          if (!approved) {
            record.status = "rejected";
            record.output = "User rejected this multi-edit.";
            return record.output;
          }
        }

        const result = await applyWorkspaceMultiEdit(relativePath, edits);
        record.status = "completed";
        record.snapshotId = result.snapshotId;
        record.unifiedDiff = result.unifiedDiff;
        callbacks.onWorkspaceMutated();
        record.output = await appendAutoDiagnostics(
          `Applied ${edits.length} edit(s) to ${relativePath}`,
          relativePath,
          runtimeConfig.autoDiagnostics,
        );
        return record.output;
      }
      case "write_file": {
        callbacks.onMoodChange("editing");
        const relativePath = String(parsedArgs.relative_path ?? "");
        const content = String(parsedArgs.content ?? "");
        const preview = await previewWorkspaceWrite(relativePath, content);
        record.unifiedDiff = preview.unifiedDiff;

        if (approvalMode === "ask") {
          record.status = "pending";
          const approved = await callbacks.onRequestApproval({
            toolCallId: record.id,
            toolName: record.name,
            summary: preview.isNewFile ? `Create ${relativePath}` : `Overwrite ${relativePath}`,
            unifiedDiff: preview.unifiedDiff,
          });
          if (!approved) {
            record.status = "rejected";
            record.output = "User rejected this file write.";
            return record.output;
          }
        }

        const result = await writeWorkspaceFile(relativePath, content);
        record.status = "completed";
        record.snapshotId = result.snapshotId;
        record.unifiedDiff = result.unifiedDiff;
        callbacks.onWorkspaceMutated();
        record.output = await appendAutoDiagnostics(
          `Wrote ${relativePath}`,
          relativePath,
          runtimeConfig.autoDiagnostics,
        );
        return record.output;
      }
      case "run_command": {
        callbacks.onMoodChange("testing");
        const command = String(parsedArgs.command ?? "");
        const safety = await assessCommandSafety(command);
        if (safety.riskLevel === "blocked") {
          record.status = "error";
          record.safetyNote = safety.reason ?? "Blocked by security policy";
          record.output = record.safetyNote;
          return record.output;
        }

        const mustAsk = approvalMode === "ask" || safety.riskLevel === "requiresExplicitApproval";
        if (mustAsk) {
          record.status = "pending";
          record.safetyNote = safety.reason ?? undefined;
          const approved = await callbacks.onRequestApproval({
            toolCallId: record.id,
            toolName: record.name,
            summary: "Run shell command",
            command,
            safetyReason: safety.reason ?? undefined,
          });
          if (!approved) {
            record.status = "rejected";
            record.output = "User rejected this command.";
            return record.output;
          }
        }

        const execution = await runWorkspaceCommand(command, 60);
        record.status = execution.exitCode === 0 ? "completed" : "error";
        record.output = [
          `Exit code: ${execution.exitCode}`,
          execution.stdout ? `STDOUT:\n${execution.stdout}` : null,
          execution.stderr ? `STDERR:\n${execution.stderr}` : null,
        ]
          .filter(Boolean)
          .join("\n\n");
        return record.output;
      }
      case "get_dev_server_logs": {
        const serverId =
          typeof parsedArgs.server_id === "string" ? parsedArgs.server_id : undefined;
        const maxLines =
          typeof parsedArgs.max_lines === "number" ? parsedArgs.max_lines : undefined;
        const logs = await getDevServerLogs(serverId, maxLines);
        record.status = "completed";
        record.output = logs || "(no dev server logs)";
        return record.output;
      }
      case "open_preview": {
        const url = String(parsedArgs.url ?? "");
        callbacks.onOpenPreviewUrl(url);
        record.status = "completed";
        record.output = `Opened ${url} in Macchiato's internal browser.`;
        return record.output;
      }
      case "remember_fact": {
        const scope: MemoryScope = parsedArgs.scope === "global" ? "global" : "project";
        const rawCategory = String(parsedArgs.category ?? "convention");
        const category: MemoryCategory = VALID_MEMORY_CATEGORIES.has(rawCategory as MemoryCategory)
          ? (rawCategory as MemoryCategory)
          : "convention";
        const content = String(parsedArgs.content ?? "").trim();
        if (!content) {
          throw new Error("Memory content cannot be empty.");
        }
        const tags = Array.isArray(parsedArgs.tags)
          ? parsedArgs.tags.filter((tag): tag is string => typeof tag === "string")
          : undefined;

        const saved = await saveMemory(scope, category, content, tags);
        callbacks.onMemoriesMutated?.();
        record.status = "completed";
        record.output = `Saved ${saved.scope} memory [${saved.id}] (${saved.category}): ${saved.content}`;
        return record.output;
      }
      case "forget_memory": {
        const id = String(parsedArgs.id ?? "").trim();
        const scope: MemoryScope = parsedArgs.scope === "global" ? "global" : "project";
        const deleted = await deleteMemory(id, scope);
        if (deleted) {
          callbacks.onMemoriesMutated?.();
        }
        record.status = "completed";
        record.output = deleted
          ? `Deleted ${scope} memory [${id}].`
          : `Memory [${id}] not found in ${scope} scope.`;
        return record.output;
      }
      case "search_memory": {
        const query = String(parsedArgs.query ?? "");
        const matches = await searchMemories(query);
        const formatted =
          matches.length === 0
            ? "No matching memories found."
            : matches
                .map((entry) => {
                  const tags = entry.tags.length > 0 ? ` [${entry.tags.join(", ")}]` : "";
                  return `[${entry.id}] (${entry.scope}/${entry.category}) ${entry.content}${tags}`;
                })
                .join("\n");
        record.status = "completed";
        record.output = formatted;
        return formatted;
      }
      default: {
        record.status = "error";
        record.output = `Unknown tool: ${record.name}`;
        return record.output;
      }
    }
  } catch (err) {
    record.status = "error";
    record.output = err instanceof Error ? err.message : String(err);
    return `Tool error: ${record.output}`;
  }
}

function safeParseJson(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}
