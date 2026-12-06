import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  Folder,
  FolderOpen,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { useState } from "react";
import { parseMajorVersion } from "../lib/knowledge";
import type { FileTreeEntry, ProjectStackReport } from "../types/studio";

interface FileTreeSidebarProps {
  isOpen?: boolean;
  stack: ProjectStackReport | null;
  fileTree: FileTreeEntry[];
  selectedFilePath: string | null;
  selectedFileContent: string | null;
  onPickWorkspace: () => void;
  onRefreshTree: () => void;
  onSelectFile: (relativePath: string) => void;
  onCloseFileViewer: () => void;
}

interface StackBadgeItem {
  label: string;
  subtle?: boolean;
}

function findMajorVersion(label: string, versions: Record<string, string>): number | null {
  const normalized = label.toLowerCase().trim();
  const candidates = [normalized, normalized.split(/\s+/)[0]];

  if (normalized.includes("next")) {
    candidates.push("next", "nextjs");
  }
  if (normalized.includes("tailwind")) {
    candidates.push("tailwindcss", "tailwind");
  }
  if (normalized.includes("svelte")) {
    candidates.push("svelte", "@sveltejs/kit");
  }

  for (const [key, version] of Object.entries(versions)) {
    const keyLower = key.toLowerCase();
    if (candidates.some((candidate) => keyLower === candidate)) {
      const major = parseMajorVersion(version);
      if (major !== null) {
        return major;
      }
    }
  }
  return null;
}

function formatStackBadgeLabel(rawLabel: string, stack: ProjectStackReport): string {
  const normalized = rawLabel.toLowerCase();
  const versions = stack.frameworkVersions ?? {};
  const major = findMajorVersion(rawLabel, versions);
  const hasVersionDigit = /\d/.test(rawLabel);

  if (normalized.includes("next")) {
    const base = hasVersionDigit || major === null ? rawLabel : `${rawLabel} ${major}`;
    if (stack.nextRouter && !normalized.includes(`(${stack.nextRouter.toLowerCase()})`)) {
      return `${base} (${stack.nextRouter})`;
    }
    return base;
  }

  if (normalized.includes("tailwind")) {
    const twVersion = stack.tailwindVersion ?? major;
    if (twVersion !== null && !hasVersionDigit) {
      return `Tailwind v${twVersion}`;
    }
    return rawLabel;
  }

  if (normalized.includes("shadcn")) {
    const count = stack.shadcnConfig?.installedComponents.length ?? 0;
    return count > 0 ? `shadcn/ui (${count})` : "shadcn/ui";
  }

  if (!hasVersionDigit && major !== null) {
    return `${rawLabel} ${major}`;
  }

  return rawLabel;
}

function buildStackBadges(stack: ProjectStackReport): StackBadgeItem[] {
  const rawItems = [...stack.frameworks, ...stack.stylingAndUi];
  if (stack.shadcnConfig && !rawItems.some((item) => item.toLowerCase().includes("shadcn"))) {
    rawItems.push("shadcn/ui");
  }
  rawItems.push(...stack.languages, ...stack.testRunners);

  const badges: StackBadgeItem[] = [];
  const seen = new Set<string>();

  for (const item of rawItems) {
    const formatted = formatStackBadgeLabel(item, stack);
    const key = formatted.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    badges.push({ label: formatted });
    if (badges.length >= 8) {
      break;
    }
  }

  if (stack.projectRules && stack.projectRules.trim().length > 0) {
    badges.push({ label: "Rules", subtle: true });
  }

  return badges;
}

export function FileTreeSidebar({
  isOpen = true,
  stack,
  fileTree,
  selectedFilePath,
  selectedFileContent,
  onPickWorkspace,
  onRefreshTree,
  onSelectFile,
  onCloseFileViewer,
}: FileTreeSidebarProps) {
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(
    new Set(["src", "app", "src-tauri"]),
  );

  const toggleDirectory = (relativePath: string) => {
    setExpandedDirs((previous) => {
      const next = new Set(previous);
      if (next.has(relativePath)) {
        next.delete(relativePath);
      } else {
        next.add(relativePath);
      }
      return next;
    });
  };

  const stackBadges = stack ? buildStackBadges(stack) : [];

  return (
    <aside
      className={
        isOpen
          ? "flex h-full w-64 shrink-0 flex-col border-r border-amber-100/10 bg-[#161311]"
          : "hidden"
      }
    >
      <div className="flex items-center justify-between border-b border-amber-100/10 px-3 py-2.5">
        <div className="min-w-0">
          <div className="truncate text-xs font-semibold tracking-wide text-amber-100">
            {stack ? stack.projectName : "No Workspace"}
          </div>
          <div className="truncate text-[10px] text-stone-400">
            {stack ? stack.workspacePath : "Open a folder to begin"}
          </div>
        </div>
        <div className="flex items-center gap-1">
          {stack && (
            <button
              type="button"
              onClick={onRefreshTree}
              title="Refresh workspace tree"
              className="rounded-md p-1.5 text-stone-400 transition hover:bg-amber-200/10 hover:text-amber-100"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={onPickWorkspace}
            className="rounded-md bg-amber-500/15 px-2 py-1 text-[11px] font-medium text-amber-200 transition hover:bg-amber-500/25"
          >
            Open
          </button>
        </div>
      </div>

      {stackBadges.length > 0 && (
        <div className="flex flex-wrap gap-1 border-b border-amber-100/10 px-3 py-2">
          {stackBadges.map((badge) => (
            <span
              key={badge.label}
              className={
                badge.subtle
                  ? "rounded-full border border-emerald-300/20 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-200/85"
                  : "rounded-full border border-amber-300/15 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-200/90"
              }
            >
              {badge.label}
            </span>
          ))}
        </div>
      )}

      <div className="flex-1 overflow-y-auto px-2 py-2">
        {fileTree.length === 0 ? (
          <div className="px-2 py-6 text-center text-xs text-stone-500">
            Open any local repo to auto-detect its stack and explore files.
          </div>
        ) : (
          <TreeNodeList
            entries={fileTree}
            depth={0}
            expandedDirs={expandedDirs}
            selectedFilePath={selectedFilePath}
            onToggleDirectory={toggleDirectory}
            onSelectFile={onSelectFile}
          />
        )}
      </div>

      {selectedFilePath && selectedFileContent !== null && (
        <div className="flex max-h-64 flex-col border-t border-amber-100/10 bg-[#100e0c]">
          <div className="flex items-center justify-between border-b border-amber-100/10 px-2.5 py-1.5">
            <span className="truncate font-mono text-[10px] text-amber-200">
              {selectedFilePath}
            </span>
            <button
              type="button"
              onClick={onCloseFileViewer}
              className="text-[10px] text-stone-400 hover:text-stone-200"
            >
              Close
            </button>
          </div>
          <pre className="flex-1 overflow-auto p-2 font-mono text-[10px] leading-relaxed text-stone-300">
            {selectedFileContent}
          </pre>
        </div>
      )}

      <div className="flex items-center gap-1.5 border-t border-amber-100/10 px-3 py-2 text-[10px] text-emerald-300/85">
        <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">Localhost-only & secrets shielded</span>
      </div>
    </aside>
  );
}

interface TreeNodeListProps {
  entries: FileTreeEntry[];
  depth: number;
  expandedDirs: Set<string>;
  selectedFilePath: string | null;
  onToggleDirectory: (relativePath: string) => void;
  onSelectFile: (relativePath: string) => void;
}

function TreeNodeList({
  entries,
  depth,
  expandedDirs,
  selectedFilePath,
  onToggleDirectory,
  onSelectFile,
}: TreeNodeListProps) {
  return (
    <div className="space-y-0.5">
      {entries.map((entry) => {
        const isExpanded = expandedDirs.has(entry.relativePath);
        const isSelected = selectedFilePath === entry.relativePath;

        return (
          <div key={entry.relativePath}>
            <button
              type="button"
              onClick={() =>
                entry.isDirectory
                  ? onToggleDirectory(entry.relativePath)
                  : onSelectFile(entry.relativePath)
              }
              style={{ paddingLeft: `${depth * 12 + 6}px` }}
              className={`flex w-full items-center gap-1.5 rounded-md py-1 pr-2 text-left text-xs transition ${
                isSelected
                  ? "bg-amber-500/20 text-amber-100"
                  : "text-stone-300 hover:bg-amber-100/5 hover:text-amber-50"
              }`}
            >
              {entry.isDirectory ? (
                <>
                  {isExpanded ? (
                    <ChevronDown className="h-3 w-3 shrink-0 text-stone-500" />
                  ) : (
                    <ChevronRight className="h-3 w-3 shrink-0 text-stone-500" />
                  )}
                  {isExpanded ? (
                    <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-400/80" />
                  ) : (
                    <Folder className="h-3.5 w-3.5 shrink-0 text-amber-400/70" />
                  )}
                </>
              ) : (
                <>
                  <span className="w-3 shrink-0" />
                  <FileCode2 className="h-3.5 w-3.5 shrink-0 text-stone-400" />
                </>
              )}
              <span className="truncate">{entry.name}</span>
            </button>

            {entry.isDirectory && isExpanded && entry.children.length > 0 && (
              <TreeNodeList
                entries={entry.children}
                depth={depth + 1}
                expandedDirs={expandedDirs}
                selectedFilePath={selectedFilePath}
                onToggleDirectory={onToggleDirectory}
                onSelectFile={onSelectFile}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
