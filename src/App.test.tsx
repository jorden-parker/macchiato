// @vitest-environment happy-dom
import { act, StrictMode, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App";
import * as bridge from "./lib/bridge";
import { runAgentConversationTurn } from "./lib/agent";
import { createRuntimeConfigFromProfile } from "./lib/profiles";
import type { SettingsDialog } from "./components/SettingsDialog";
import type { ChatWorkspacePane } from "./components/ChatWorkspacePane";

vi.mock("./components/PreviewAndServerPane", () => ({ PreviewAndServerPane: () => null }));
vi.mock("./lib/bridge");
vi.mock("./lib/agent");
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ isFullscreen: async () => false, onResized: async () => () => {} }),
}));
let settings: ComponentProps<typeof SettingsDialog>;
vi.mock("./components/SettingsDialog", async (load) => {
  const { SettingsDialog: Dialog } = await load<typeof import("./components/SettingsDialog")>();
  return {
    SettingsDialog: (props: typeof settings) => {
      settings = props;
      return <Dialog {...props} />;
    },
  };
});
let chat: ComponentProps<typeof ChatWorkspacePane>;
vi.mock("./components/ChatWorkspacePane", async (load) => {
  const { ChatWorkspacePane: Pane } = await load<typeof import("./components/ChatWorkspacePane")>();
  return {
    ChatWorkspacePane: (props: typeof chat) => {
      chat = props;
      return <Pane {...props} hasWorkspace />;
    },
  };
});

const config = createRuntimeConfigFromProfile("mlx-local-server");
let el: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let resolve: () => void;
let reject: (reason: string) => void;
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => saved.get(k),
    setItem: (k: string, v: string) => saved.set(k, v),
    clear: () => saved.clear(),
  });
  localStorage.setItem("macchiato.runtimeConfig.v1", JSON.stringify(config));
  vi.mocked(bridge.isTauriEnvironment).mockReturnValue(true);
  vi.mocked(bridge.checkLocalRuntime).mockResolvedValue({
    baseUrl: config.baseUrl,
    connected: true,
    models: ["unrelated"],
    error: null,
  });
  vi.mocked(bridge.detectInstalledRuntimes).mockResolvedValue({
    ollama: false,
    mlx: true,
    llamaCpp: false,
  });
  vi.mocked(bridge.getLocalRuntimeStatus).mockResolvedValue({
    status: {
      running: false,
      backend: null,
      model: null,
      baseUrl: null,
      commandPreview: null,
      pullingModel: null,
      lastError: null,
    },
    logs: [],
  });
  for (const listen of [
    bridge.listenToRuntimeLogs,
    bridge.listenToRuntimeStatus,
    bridge.listenToDevServerLogs,
    bridge.listenToDevServerUrls,
    bridge.listenToDevServerExits,
  ])
    vi.mocked(listen).mockResolvedValue(() => {});
  vi.mocked(bridge.prepareMlxModel).mockImplementation(
    () =>
      new Promise<void>((ok, bad) => {
        resolve = ok;
        reject = bad;
      }),
  );
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () =>
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  vi.unstubAllGlobals();
});

it("prepares only the configured model; a pending or failed probe blocks sends without losing the draft", async () => {
  expect(bridge.prepareMlxModel).toHaveBeenCalledTimes(1);
  expect(bridge.prepareMlxModel).toHaveBeenCalledWith(config.baseUrl, config.model);
  expect(chat.runtimeDisplayState.phase).toBe("preparing");
  const logs = vi.mocked(bridge.listenToRuntimeLogs).mock.lastCall?.[0];
  if (!logs) throw new Error("Missing runtime log listener");
  await act(async () =>
    logs({ stream: "stderr", line: "Reconstructing file: 41%", replaceLast: true }),
  );
  expect(chat.runtimeDisplayState.progressPercent).toBe(41);
  const draft = el.querySelector("textarea");
  if (!draft) throw new Error("Missing composer");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      draft,
      "keep my draft",
    );
    draft.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const send = el.querySelector<HTMLButtonElement>('button[title="Send message"]');
  if (!send) throw new Error("Missing send button");
  expect(send.disabled).toBe(true);
  await act(async () => {
    draft.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    chat.onSendMessage("sibling path");
  });
  expect(draft.value).toBe("keep my draft");
  expect(runAgentConversationTurn).not.toHaveBeenCalled();
  await act(async () => reject("not enough disk space"));
  expect(chat.runtimeDisplayState.detail).toBe("not enough disk space");
  expect(bridge.prepareMlxModel).toHaveBeenCalledTimes(1);
  const retry = Array.from(el.querySelectorAll("button")).find((b) =>
    b.textContent.includes("Retry preparation"),
  );
  if (!retry) throw new Error("Missing retry button");
  await act(async () => retry.click());
  expect(bridge.prepareMlxModel).toHaveBeenCalledTimes(2);
  expect(chat.runtimeDisplayState.progressPercent).toBeNull();
  await act(async () => resolve());
  expect(chat.runtimeDisplayState.phase).toBe("ready");
  expect(send.disabled).toBe(false);
});

it("invalidates readiness on managed stop and ignores an old health check after restart", async () => {
  const status = vi.mocked(bridge.listenToRuntimeStatus).mock.lastCall?.[0];
  if (!status) throw new Error("Missing status listener");
  const running = {
    running: true,
    backend: "mlx",
    baseUrl: config.baseUrl,
    model: config.model,
    pullingModel: null,
    lastError: null,
    commandPreview: null,
  };
  await act(async () => status(running));
  await act(async () => settings.onRefreshHealth());
  expect(bridge.prepareMlxModel).toHaveBeenCalledTimes(1);
  await act(async () => resolve()); // finish the probe from before the managed start
  expect(chat.runtimeDisplayState.phase).toBe("preparing");
  expect(bridge.prepareMlxModel).toHaveBeenCalledTimes(2);
  await act(async () => resolve());
  expect(chat.runtimeDisplayState.phase).toBe("ready");
  let finish!: (report: Awaited<ReturnType<typeof bridge.checkLocalRuntime>>) => void;
  vi.mocked(bridge.checkLocalRuntime).mockImplementationOnce(
    () =>
      new Promise((ok) => {
        finish = ok;
      }),
  );
  await act(async () => settings.onRefreshHealth());
  await act(async () => status({ ...running, running: false }));
  await act(async () => status(running));
  await act(async () =>
    finish({ baseUrl: config.baseUrl, connected: true, models: [config.model], error: null }),
  );
  expect(chat.runtimeDisplayState.phase).toBe("starting");
  await act(async () => settings.onRefreshHealth());
  expect(chat.runtimeDisplayState.phase).toBe("preparing");
});

it("reports MLX server connectivity, not models ready, in Settings", async () => {
  await act(async () => chat.onOpenSettings());
  expect(el.textContent).toContain("MLX server connected — Preparing model");
  expect(el.textContent).not.toContain("local model(s) ready");
  expect(el.textContent).not.toContain("Ready to brew");
  expect(el.querySelector('[aria-label*="Ready to brew"]')).toBeNull();
  const start = Array.from(el.querySelectorAll("button")).find((b) =>
    b.textContent.includes("Start Server"),
  );
  expect(start?.disabled).toBe(true);
});

it("requires deliberate selection after editing and rejects stale results on reconnect", async () => {
  await act(async () => resolve());
  const staleSend = chat.onSendMessage;
  await act(async () => settings.onChangeConfig({ ...config, model: "partial" }));
  expect(chat.runtimeDisplayState.phase).toBe("connected");
  expect(bridge.prepareMlxModel).toHaveBeenCalledTimes(1);
  const chosen = { ...config, model: "chosen/weights" };
  await act(async () => {
    settings.onChangeConfig(chosen);
    settings.onRefreshHealth();
  });
  expect(bridge.prepareMlxModel).toHaveBeenLastCalledWith(config.baseUrl, chosen.model);
  const staleResolve = resolve;
  vi.mocked(bridge.checkLocalRuntime).mockResolvedValueOnce({
    connected: false,
    baseUrl: config.baseUrl,
    models: [],
    error: "offline",
  });
  await act(async () => settings.onRefreshHealth());
  expect(chat.runtimeDisplayState.phase).toBe("disconnected");
  await act(async () => settings.onRefreshHealth());
  await act(async () => staleResolve());
  expect(chat.runtimeDisplayState.phase).toBe("preparing");
  await act(async () => resolve());
  expect(chat.runtimeDisplayState.phase).toBe("ready");
  await act(async () => staleSend("obsolete target"));
  expect(runAgentConversationTurn).not.toHaveBeenCalled();
});
