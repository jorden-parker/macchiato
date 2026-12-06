import type {
  ApprovalMode,
  ChatTurn,
  MascotMood,
  PendingApproval,
  PlaybookId,
  ProjectStackReport,
  RuntimeConfig,
  ToolCallRecord,
} from "../types/studio";
import {
  applyWorkspaceEdit,
  assessCommandSafety,
  listWorkspaceDirectory,
  listenToStreamChunks,
  listenToStreamFinished,
  previewWorkspaceEdit,
  previewWorkspaceWrite,
  readWorkspaceFile,
  runWorkspaceCommand,
  searchWorkspaceCode,
  streamChatCompletion,
  writeWorkspaceFile,
} from "./bridge";
import { composeSystemPrompt } from "./playbooks";

export const AGENT_TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "list_dir",
      description: "List files and subdirectories inside a workspace directory.",
      parameters: {
        type: "object",
        properties: {
          relative_path: {
            type: "string",
            description: "Workspace-relative directory path. Omit for project root.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a file from the workspace with line numbers.",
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
      description: "Search across workspace source files for a literal text match.",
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
      name: "edit_file",
      description: "Apply a surgical search-and-replace edit to an existing workspace file.",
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
      name: "write_file",
      description: "Create a new file or replace the full contents of a workspace file.",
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
      description: "Run a shell command in the workspace (tests, typecheck, lint, build).",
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
      name: "open_preview",
      description: "Open a localhost URL inside Macchiato's internal browser preview pane.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "Localhost URL such as http://localhost:3000" },
        },
        required: ["url"],
      },
    },
  },
];

interface AccumulatedToolCall {
  id: string;
  name: string;
  argumentsText: string;
}

export interface AgentTurnCallbacks {
  onAssistantUpdate: (content: string, toolCalls: ToolCallRecord[]) => void;
  onMoodChange: (mood: MascotMood) => void;
  onRequestApproval: (approval: Omit<PendingApproval, "resolve">) => Promise<boolean>;
  onWorkspaceMutated: () => void;
  onOpenPreviewUrl: (url: string) => void;
  onStreamIdAssigned: (requestId: string | null) => void;
}

const MAX_AGENT_ITERATIONS = 10;

export async function runAgentConversationTurn(params: {
  history: ChatTurn[];
  runtimeConfig: RuntimeConfig;
  activePlaybooks: PlaybookId[];
  projectStack: ProjectStackReport | null;
  approvalMode: ApprovalMode;
  callbacks: AgentTurnCallbacks;
}): Promise<{ content: string; toolCalls: ToolCallRecord[] }> {
  const { history, runtimeConfig, activePlaybooks, projectStack, approvalMode, callbacks } = params;

  const systemPrompt = composeSystemPrompt(activePlaybooks, projectStack);
  const wireMessages: Array<Record<string, unknown>> = [
    { role: "system", content: systemPrompt },
    ...history.map((turn) => ({
      role: turn.role,
      content: turn.content,
    })),
  ];

  let combinedContent = "";
  const allToolRecords: ToolCallRecord[] = [];

  for (let iteration = 0; iteration < MAX_AGENT_ITERATIONS; iteration++) {
    callbacks.onMoodChange("brewing");

    const streamOutcome = await executeSingleStreamRound({
      runtimeConfig,
      messages: wireMessages,
      onContentDelta: (delta) => {
        combinedContent += delta;
        callbacks.onAssistantUpdate(combinedContent, [...allToolRecords]);
      },
      onStreamIdAssigned: callbacks.onStreamIdAssigned,
    });

    if (streamOutcome.error) {
      callbacks.onMoodChange("error");
      throw new Error(streamOutcome.error);
    }

    if (streamOutcome.cancelled || streamOutcome.toolCalls.length === 0) {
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

    for (const toolCall of streamOutcome.toolCalls) {
      const record: ToolCallRecord = {
        id: toolCall.id,
        name: toolCall.name,
        argumentsJson: toolCall.argumentsText,
        status: "running",
      };
      allToolRecords.push(record);
      callbacks.onAssistantUpdate(combinedContent, [...allToolRecords]);

      const executionOutput = await executeToolWithGuardrails({
        record,
        approvalMode,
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

  callbacks.onMoodChange("happy");
  return { content: combinedContent, toolCalls: allToolRecords };
}

async function executeSingleStreamRound(params: {
  runtimeConfig: RuntimeConfig;
  messages: Array<Record<string, unknown>>;
  onContentDelta: (delta: string) => void;
  onStreamIdAssigned: (requestId: string | null) => void;
}): Promise<{
  roundContent: string;
  toolCalls: AccumulatedToolCall[];
  cancelled: boolean;
  error: string | null;
}> {
  const { runtimeConfig, messages, onContentDelta, onStreamIdAssigned } = params;
  const requestId = crypto.randomUUID();
  onStreamIdAssigned(requestId);

  let roundContent = "";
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
      const orderedTools = Array.from(toolCallByIndex.entries())
        .sort(([left], [right]) => left - right)
        .map(([, value]) => value);
      resolve({
        roundContent,
        toolCalls: orderedTools,
        cancelled,
        error,
      });
    };

    Promise.all([
      listenToStreamChunks((payload) => {
        if (payload.requestId !== requestId) {
          return;
        }
        if (payload.contentDelta) {
          roundContent += payload.contentDelta;
          onContentDelta(payload.contentDelta);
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
          model: runtimeConfig.model,
          temperature: runtimeConfig.temperature,
          contextWindow: runtimeConfig.contextWindow,
          maxTokens: runtimeConfig.maxTokens,
          disableThinking: runtimeConfig.disableThinking,
          messages,
          tools: AGENT_TOOL_DEFINITIONS,
        });
      })
      .catch((err) => {
        finalize(false, err instanceof Error ? err.message : String(err));
      });
  });
}

async function executeToolWithGuardrails(params: {
  record: ToolCallRecord;
  approvalMode: ApprovalMode;
  callbacks: AgentTurnCallbacks;
}): Promise<string> {
  const { record, approvalMode, callbacks } = params;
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
        record.output = `Applied edit to ${relativePath}`;
        callbacks.onWorkspaceMutated();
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
        record.output = `Wrote ${relativePath}`;
        callbacks.onWorkspaceMutated();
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
            summary: `Run shell command`,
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
      case "open_preview": {
        const url = String(parsedArgs.url ?? "");
        callbacks.onOpenPreviewUrl(url);
        record.status = "completed";
        record.output = `Opened ${url} in Macchiato's internal browser.`;
        return record.output;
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
