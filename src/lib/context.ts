import type {
  ChatTurn,
  ContextUsageMetrics,
  ConversationCheckpoint,
  ToolCallRecord,
} from "../types/studio";

export const AUTO_COMPACT_THRESHOLD_PERCENT = 70;
export const DEFAULT_KEEP_RECENT_TURNS = 4;

const MAX_SESSION_TITLE_CHARS = 52;
const MAX_TURN_TOOL_DIGEST_CHARS = 750;
const MAX_CHECKPOINT_SUMMARY_CHARS = 2400;
const MAX_WORKING_LEDGER_FILES = 14;
const MIN_LLM_SUMMARY_CHARS = 40;

const READ_TOOLS = new Set(["read_file", "list_dir", "find_files", "search_code"]);
const EDIT_TOOLS = new Set(["edit_file", "multi_edit", "write_file"]);
const FILE_LEDGER_TOOLS = new Set(["read_file", "edit_file", "multi_edit", "write_file"]);
const LOOKUP_TOOLS = new Set(["lookup_package_api", "search_docs", "get_dev_server_logs"]);
const MEMORY_TOOLS = new Set(["remember_fact", "forget_memory"]);

interface DiffCounts {
  added: number;
  removed: number;
}

interface EditEntrySummary {
  path: string;
  added: number;
  removed: number;
  hasDiff: boolean;
  rejected: boolean;
  errored: boolean;
}

interface CommandEntrySummary {
  command: string;
  outcome: string;
}

interface ExtractedToolActivity {
  reads: string[];
  edits: EditEntrySummary[];
  commands: CommandEntrySummary[];
  lookups: string[];
  memories: string[];
}

function safeParseToolArgs(argumentsJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(argumentsJson);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncateCleanly(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  if (maxChars <= 1) {
    return text.slice(0, Math.max(0, maxChars));
  }
  const slice = text.slice(0, maxChars - 1);
  const lastBreak = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf(" "));
  const cut = lastBreak >= Math.floor(maxChars * 0.5) ? slice.slice(0, lastBreak) : slice;
  return `${cut.trimEnd()}…`;
}

function pushUnique(list: string[], seen: Set<string>, value: string): void {
  const trimmed = value.trim();
  if (!trimmed || seen.has(trimmed)) {
    return;
  }
  seen.add(trimmed);
  list.push(trimmed);
}

function countDiffLines(unifiedDiff?: string): DiffCounts | null {
  if (!unifiedDiff?.trim()) {
    return null;
  }

  const lines = unifiedDiff.split(/\r?\n/);
  const hasHunkHeader = lines.some((line) => line.startsWith("@@"));
  let inHunk = !hasHunkHeader;
  let added = 0;
  let removed = 0;

  for (const line of lines) {
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (line.startsWith("+++ ") || line.startsWith("--- ") || line === "+++" || line === "---") {
      if (hasHunkHeader) {
        inHunk = false;
      }
      continue;
    }
    if (!inHunk) {
      continue;
    }
    if (line.startsWith("+")) {
      added += 1;
    } else if (line.startsWith("-")) {
      removed += 1;
    }
  }

  if (added === 0 && removed === 0) {
    return null;
  }
  return { added, removed };
}

function summarizeCommandOutcome(toolCall: ToolCallRecord): string {
  if (toolCall.status === "rejected") {
    return "rejected";
  }

  const output = toolCall.output ?? "";
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  let exitCode: string | null = null;
  let firstLine: string | null = null;

  for (const line of lines) {
    const exitMatch = /^Exit code:\s*(\d+)/i.exec(line);
    if (exitMatch) {
      exitCode = exitMatch[1] ?? null;
      continue;
    }
    if (/^(STDOUT|STDERR):$/i.test(line)) {
      continue;
    }
    firstLine = truncateCleanly(line, 96);
    break;
  }

  const prefix =
    exitCode !== null
      ? `exit ${exitCode}`
      : toolCall.status === "error"
        ? "error"
        : toolCall.status;
  return firstLine ? `${prefix} (${firstLine})` : prefix;
}

function formatEditEntry(entry: EditEntrySummary): string {
  const parts: string[] = [entry.path];
  if (entry.hasDiff) {
    parts.push(`(+${entry.added}/-${entry.removed})`);
  }
  if (entry.rejected) {
    parts.push("[rejected]");
  } else if (entry.errored) {
    parts.push("[error]");
  }
  return parts.join(" ");
}

function extractToolActivity(toolCalls: ToolCallRecord[]): ExtractedToolActivity {
  const reads: string[] = [];
  const seenReads = new Set<string>();

  const editMap = new Map<string, EditEntrySummary>();
  const commands: CommandEntrySummary[] = [];

  const lookups: string[] = [];
  const seenLookups = new Set<string>();

  const memories: string[] = [];
  const seenMemories = new Set<string>();

  for (const call of toolCalls) {
    const args = safeParseToolArgs(call.argumentsJson);
    const statusSuffix =
      call.status === "rejected" ? " [rejected]" : call.status === "error" ? " [error]" : "";

    if (READ_TOOLS.has(call.name)) {
      if (call.name === "read_file") {
        const path = typeof args.relative_path === "string" ? args.relative_path.trim() : "";
        if (path) {
          pushUnique(reads, seenReads, `${path}${statusSuffix}`);
        }
      } else if (call.name === "list_dir") {
        const path =
          typeof args.relative_path === "string" && args.relative_path.trim()
            ? args.relative_path.trim()
            : ".";
        pushUnique(reads, seenReads, `dir:${path}${statusSuffix}`);
      } else if (call.name === "find_files") {
        const pattern = typeof args.pattern === "string" ? args.pattern.trim() : "";
        if (pattern) {
          pushUnique(reads, seenReads, `find:${pattern}${statusSuffix}`);
        }
      } else if (call.name === "search_code") {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (query) {
          pushUnique(reads, seenReads, `search:"${truncateCleanly(query, 48)}"${statusSuffix}`);
        }
      }
      continue;
    }

    if (EDIT_TOOLS.has(call.name)) {
      const path = typeof args.relative_path === "string" ? args.relative_path.trim() : "";
      if (!path) {
        continue;
      }
      const existing = editMap.get(path) ?? {
        path,
        added: 0,
        removed: 0,
        hasDiff: false,
        rejected: false,
        errored: false,
      };
      if (call.status === "rejected") {
        existing.rejected = true;
      } else if (call.status === "error") {
        existing.errored = true;
      } else {
        const counts = countDiffLines(call.unifiedDiff);
        if (counts) {
          existing.added += counts.added;
          existing.removed += counts.removed;
          existing.hasDiff = true;
        }
      }
      editMap.set(path, existing);
      continue;
    }

    if (call.name === "run_command") {
      const command = typeof args.command === "string" ? collapseWhitespace(args.command) : "";
      if (!command) {
        continue;
      }
      commands.push({
        command: truncateCleanly(command, 80),
        outcome: summarizeCommandOutcome(call),
      });
      continue;
    }

    if (LOOKUP_TOOLS.has(call.name)) {
      if (call.name === "lookup_package_api") {
        const pkg = typeof args.package_name === "string" ? args.package_name.trim() : "";
        const sym = typeof args.symbol_query === "string" ? args.symbol_query.trim() : "";
        if (pkg) {
          pushUnique(lookups, seenLookups, `${pkg}${sym ? `.${sym}` : ""}${statusSuffix}`);
        }
      } else if (call.name === "search_docs") {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (query) {
          pushUnique(lookups, seenLookups, `docs:"${truncateCleanly(query, 48)}"${statusSuffix}`);
        }
      } else if (call.name === "get_dev_server_logs") {
        const serverId = typeof args.server_id === "string" ? args.server_id.trim() : "";
        pushUnique(lookups, seenLookups, `logs:${serverId || "dev-server"}${statusSuffix}`);
      }
      continue;
    }

    if (MEMORY_TOOLS.has(call.name)) {
      if (call.name === "remember_fact") {
        const scope = typeof args.scope === "string" ? args.scope : "project";
        const category = typeof args.category === "string" ? args.category : "convention";
        const content = typeof args.content === "string" ? collapseWhitespace(args.content) : "";
        if (content) {
          pushUnique(
            memories,
            seenMemories,
            `remember(${scope}/${category}): ${truncateCleanly(content, 80)}${statusSuffix}`,
          );
        }
      } else if (call.name === "forget_memory") {
        const scope = typeof args.scope === "string" ? args.scope : "project";
        const id = typeof args.id === "string" ? args.id.trim() : "";
        if (id) {
          pushUnique(memories, seenMemories, `forget(${scope}): ${id}${statusSuffix}`);
        }
      }
    }
  }

  return {
    reads,
    edits: Array.from(editMap.values()),
    commands,
    lookups,
    memories,
  };
}

/**
 * Estimates token count using Macchiato's 3.8 chars/token heuristic.
 */
export function estimateTextTokens(text: string): number {
  if (!text) {
    return 0;
  }
  return Math.ceil(text.length / 3.8);
}

/**
 * Derives a clean single-line session title from the first non-empty user turn.
 */
export function deriveSessionTitle(turns: ChatTurn[]): string {
  for (const turn of turns) {
    if (turn.role !== "user") {
      continue;
    }
    const normalized = collapseWhitespace(turn.content);
    if (!normalized) {
      continue;
    }
    return truncateCleanly(normalized, MAX_SESSION_TITLE_CHARS);
  }
  return "New Session";
}

/**
 * Returns the suffix of turns not yet covered by a conversation checkpoint.
 */
export function selectUncoveredTurns(
  turns: ChatTurn[],
  checkpoint: ConversationCheckpoint | null,
): ChatTurn[] {
  if (!checkpoint) {
    return turns;
  }
  const index = turns.findIndex((turn) => turn.id === checkpoint.compactedThroughTurnId);
  if (index === -1) {
    return turns;
  }
  return turns.slice(index + 1);
}

/**
 * Extracts a compact, high-signal working digest from a turn's tool calls.
 */
export function buildTurnToolDigest(turn: ChatTurn): string | null {
  if (!turn.toolCalls || turn.toolCalls.length === 0) {
    return null;
  }

  const activity = extractToolActivity(turn.toolCalls);
  const lines: string[] = [];

  if (activity.reads.length > 0) {
    lines.push(`Read: ${activity.reads.join(", ")}`);
  }
  if (activity.edits.length > 0) {
    lines.push(`Edited: ${activity.edits.map(formatEditEntry).join(", ")}`);
  }
  if (activity.commands.length > 0) {
    lines.push(
      `Commands: ${activity.commands.map((cmd) => `\`${cmd.command}\` -> ${cmd.outcome}`).join("; ")}`,
    );
  }
  if (activity.lookups.length > 0) {
    lines.push(`Lookups: ${activity.lookups.join(", ")}`);
  }
  if (activity.memories.length > 0) {
    lines.push(`Memory: ${activity.memories.join("; ")}`);
  }

  if (lines.length === 0) {
    return null;
  }

  return truncateCleanly(lines.join("\n"), MAX_TURN_TOOL_DIGEST_CHARS);
}

/**
 * Builds the volatile per-turn context footer appended only to the latest user turn
 * so the system prompt remains byte-for-byte stable for KV caching.
 */
export function buildWorkingContextFooter(params: {
  activeFilePath?: string | null;
  activeServerUrl?: string | null;
  turns: ChatTurn[];
  checkpoint: ConversationCheckpoint | null;
}): string | null {
  const { activeFilePath, activeServerUrl, turns } = params;

  const touchedFiles: string[] = [];
  const seenFiles = new Set<string>();

  for (const turn of turns) {
    for (const toolCall of turn.toolCalls) {
      if (!FILE_LEDGER_TOOLS.has(toolCall.name)) {
        continue;
      }
      if (toolCall.status === "rejected" || toolCall.status === "error") {
        continue;
      }
      const args = safeParseToolArgs(toolCall.argumentsJson);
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

  const recentFiles = touchedFiles.slice(-MAX_WORKING_LEDGER_FILES);
  const lines: string[] = [];

  if (activeFilePath?.trim()) {
    lines.push(`Active file in viewer: ${activeFilePath.trim()}`);
  }
  if (activeServerUrl?.trim()) {
    lines.push(`Running dev server: ${activeServerUrl.trim()}`);
  }
  if (recentFiles.length > 0) {
    lines.push(`Working file ledger: ${recentFiles.join(", ")}`);
  }

  if (lines.length === 0) {
    return null;
  }

  return `[Working Context]\n${lines.join("\n")}`;
}

/**
 * Builds KV-cache-friendly wire messages with an immutable system prompt,
 * optional alternating checkpoint pair, uncovered turns with tool digests,
 * and the volatile context footer on the final user turn only.
 */
export function buildContextWireMessages(params: {
  systemPrompt: string;
  turns: ChatTurn[];
  checkpoint: ConversationCheckpoint | null;
  activeFilePath?: string | null;
  activeServerUrl?: string | null;
}): Array<Record<string, unknown>> {
  const { systemPrompt, turns, checkpoint, activeFilePath, activeServerUrl } = params;

  const messages: Array<Record<string, unknown>> = [{ role: "system", content: systemPrompt }];

  if (checkpoint) {
    messages.push({
      role: "user",
      content: `[Working Context Checkpoint — summarizes earlier ${checkpoint.compactedTurnCount} turns]\n${checkpoint.summary}`,
    });
    messages.push({
      role: "assistant",
      content:
        "Understood. I have the full working context checkpoint and will continue from here.",
    });
  }

  const uncoveredTurns = selectUncoveredTurns(turns, checkpoint);
  let lastUserMessageIndex = -1;

  for (const turn of uncoveredTurns) {
    if (turn.role === "user") {
      lastUserMessageIndex = messages.length;
      messages.push({ role: "user", content: turn.content });
      continue;
    }

    const digest = buildTurnToolDigest(turn);
    let content = turn.content;
    if (digest) {
      content = turn.content.trim()
        ? `${turn.content}\n\n[Turn Tool Activity]\n${digest}`
        : `[Turn Tool Activity]\n${digest}`;
    }
    messages.push({ role: "assistant", content });
  }

  const footer = buildWorkingContextFooter({
    activeFilePath,
    activeServerUrl,
    turns,
    checkpoint,
  });

  if (footer && lastUserMessageIndex !== -1) {
    const target = messages[lastUserMessageIndex];
    if (target) {
      const existing = typeof target.content === "string" ? target.content : "";
      messages[lastUserMessageIndex] = {
        ...target,
        content: existing.trim() ? `${existing}\n\n${footer}` : footer,
      };
    }
  }

  return messages;
}

/**
 * Computes context window utilization metrics and auto-compaction readiness.
 */
export function computeContextUsageMetrics(params: {
  systemPrompt: string;
  turns: ChatTurn[];
  checkpoint: ConversationCheckpoint | null;
  contextWindow: number;
}): ContextUsageMetrics {
  const { systemPrompt, turns, checkpoint, contextWindow } = params;
  const wireMessages = buildContextWireMessages({
    systemPrompt,
    turns,
    checkpoint,
  });

  const estimatedTokens = wireMessages.reduce((sum, message) => {
    const text = typeof message.content === "string" ? message.content : JSON.stringify(message);
    return sum + estimateTextTokens(text);
  }, 0);

  const safeWindow = Math.max(1, contextWindow);
  const percentUsed = Math.min(100, Math.round((estimatedTokens / safeWindow) * 100));
  const uncoveredTurns = selectUncoveredTurns(turns, checkpoint);
  const shouldAutoCompact =
    percentUsed >= AUTO_COMPACT_THRESHOLD_PERCENT && uncoveredTurns.length >= 6;

  return {
    estimatedTokens,
    contextWindow,
    percentUsed,
    shouldAutoCompact,
    compactedTurnCount: checkpoint?.compactedTurnCount ?? 0,
    activeTurnCount: uncoveredTurns.length,
  };
}

/**
 * Pure, instant fallback summarizer that merges any prior checkpoint with
 * structured facts extracted deterministically from turns being compacted.
 */
export function buildDeterministicCheckpointSummary(
  turnsToCompact: ChatTurn[],
  previousCheckpoint: ConversationCheckpoint | null,
): string {
  const userGoals: string[] = [];
  const seenGoals = new Set<string>();
  const decisions: string[] = [];
  const allToolCalls: ToolCallRecord[] = [];

  for (const turn of turnsToCompact) {
    if (turn.role === "user") {
      const normalized = collapseWhitespace(turn.content);
      if (normalized) {
        pushUnique(userGoals, seenGoals, truncateCleanly(normalized, 160));
      }
    } else if (turn.role === "assistant") {
      const normalized = collapseWhitespace(turn.content);
      if (normalized) {
        decisions.push(truncateCleanly(normalized, 180));
      }
    }
    if (turn.toolCalls.length > 0) {
      allToolCalls.push(...turn.toolCalls);
    }
  }

  const activity = extractToolActivity(allToolCalls);
  const sections: string[] = [];

  if (previousCheckpoint?.summary.trim()) {
    sections.push(`## Earlier Context\n${truncateCleanly(previousCheckpoint.summary.trim(), 700)}`);
  }

  if (userGoals.length > 0) {
    const goalBullets = userGoals.slice(-4).map((goal) => `- ${goal}`);
    sections.push(`## Current Goal\n${goalBullets.join("\n")}`);
  }

  if (activity.reads.length > 0 || activity.edits.length > 0) {
    const fileLines: string[] = [];
    if (activity.reads.length > 0) {
      fileLines.push(`- Read: ${activity.reads.slice(-14).join(", ")}`);
    }
    if (activity.edits.length > 0) {
      fileLines.push(`- Modified: ${activity.edits.map(formatEditEntry).join(", ")}`);
    }
    sections.push(`## Files Read & Modified\n${fileLines.join("\n")}`);
  }

  if (activity.commands.length > 0) {
    const cmdLines = activity.commands
      .slice(-6)
      .map((cmd) => `- \`${cmd.command}\`: ${cmd.outcome}`);
    sections.push(`## Verification & Commands\n${cmdLines.join("\n")}`);
  }

  if (decisions.length > 0 || activity.memories.length > 0) {
    const decisionLines = decisions.slice(-4).map((entry) => `- ${entry}`);
    for (const mem of activity.memories.slice(-3)) {
      decisionLines.push(`- ${mem}`);
    }
    sections.push(`## Decisions & Progress\n${decisionLines.join("\n")}`);
  }

  if (sections.length === 0) {
    return "No notable activity recorded.";
  }

  return truncateCleanly(sections.join("\n\n"), MAX_CHECKPOINT_SUMMARY_CHARS);
}

/**
 * Builds the [system, user] prompt pair for an LLM to synthesize a concise
 * structured working context checkpoint.
 */
export function buildCompactionPromptMessages(
  turnsToCompact: ChatTurn[],
  previousCheckpoint: ConversationCheckpoint | null,
): Array<Record<string, unknown>> {
  const systemPrompt = [
    "You compress coding conversations into a crisp working context checkpoint (<400 words).",
    "Output ONLY markdown using these exact headings:",
    "## Current Goal",
    "## Decisions & Architecture",
    "## Files Read & Modified",
    "## Verification & Errors",
    "## Open Next Steps",
    "Preserve exact file paths, symbol names, command outcomes, and unresolved errors. Omit filler.",
  ].join("\n");

  const transcriptBlocks: string[] = [];
  if (previousCheckpoint?.summary.trim()) {
    transcriptBlocks.push(`[Previous Checkpoint]\n${previousCheckpoint.summary.trim()}`);
  }

  for (const turn of turnsToCompact) {
    const header = `[${turn.role.toUpperCase()}]`;
    const body = turn.content.trim() || "(no text)";
    const digest = turn.role === "assistant" ? buildTurnToolDigest(turn) : null;
    transcriptBlocks.push(
      digest ? `${header} ${body}\n[Turn Tool Activity]\n${digest}` : `${header} ${body}`,
    );
  }

  const userPrompt = [
    "Synthesize an updated working context checkpoint from the history below:",
    "",
    transcriptBlocks.join("\n\n"),
  ].join("\n");

  return [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ];
}

/**
 * Compacts older uncovered turns into a ConversationCheckpoint while keeping
 * at least `keepRecentTurns` (minimum 2) recent turns intact.
 */
export async function compactConversationTurns(params: {
  turns: ChatTurn[];
  previousCheckpoint: ConversationCheckpoint | null;
  keepRecentTurns?: number;
  summarizeWithLlm?: (messages: Array<Record<string, unknown>>) => Promise<string | null>;
}): Promise<ConversationCheckpoint | null> {
  const { turns, previousCheckpoint, keepRecentTurns, summarizeWithLlm } = params;

  const uncovered = selectUncoveredTurns(turns, previousCheckpoint);
  const keep = Math.max(2, keepRecentTurns ?? DEFAULT_KEEP_RECENT_TURNS);
  if (uncovered.length <= keep) {
    return null;
  }

  const turnsToCompact = uncovered.slice(0, uncovered.length - keep);
  const lastCompactedTurn = turnsToCompact[turnsToCompact.length - 1];
  if (!lastCompactedTurn) {
    return null;
  }

  let summary: string | null = null;
  if (summarizeWithLlm) {
    try {
      const promptMessages = buildCompactionPromptMessages(turnsToCompact, previousCheckpoint);
      const llmOutput = await summarizeWithLlm(promptMessages);
      const trimmed = llmOutput?.trim() ?? "";
      if (trimmed.length >= MIN_LLM_SUMMARY_CHARS) {
        summary = trimmed;
      }
    } catch {
      summary = null;
    }
  }

  if (!summary) {
    summary = buildDeterministicCheckpointSummary(turnsToCompact, previousCheckpoint);
  }

  return {
    summary,
    compactedTurnCount: (previousCheckpoint?.compactedTurnCount ?? 0) + turnsToCompact.length,
    compactedThroughTurnId: lastCompactedTurn.id,
    updatedAt: new Date().toISOString(),
  };
}
