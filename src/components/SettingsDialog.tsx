import { RefreshCw, Shield, X } from "lucide-react";
import { useId } from "react";
import { HARDWARE_PROFILES, createRuntimeConfigFromProfile } from "../lib/profiles";
import type { RuntimeConfig, RuntimeHealthReport } from "../types/studio";

interface SettingsDialogProps {
  isOpen: boolean;
  runtimeConfig: RuntimeConfig;
  runtimeHealth: RuntimeHealthReport | null;
  isCheckingHealth: boolean;
  onChangeConfig: (next: RuntimeConfig) => void;
  onRefreshHealth: (baseUrl?: string) => void;
  onClose: () => void;
}

export function SettingsDialog({
  isOpen,
  runtimeConfig,
  runtimeHealth,
  isCheckingHealth,
  onChangeConfig,
  onRefreshHealth,
  onClose,
}: SettingsDialogProps) {
  const endpointInputId = useId();
  const modelInputId = useId();
  const contextWindowInputId = useId();
  const temperatureInputId = useId();

  if (!isOpen) {
    return null;
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="w-full max-w-xl rounded-2xl border border-amber-200/15 bg-[#191512] shadow-2xl">
        <div className="flex items-center justify-between border-b border-amber-100/10 px-5 py-4">
          <div>
            <h2 className="text-sm font-semibold text-amber-50">Local Runtime & Security</h2>
            <p className="text-xs text-stone-400">
              100% on-device inference for Apple Silicon — remote endpoints are hard-blocked.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-stone-400 hover:bg-amber-100/10 hover:text-amber-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-[75vh] space-y-5 overflow-y-auto px-5 py-4">
          <div>
            <div className="mb-2 text-xs font-medium text-amber-200/90">Hardware Profiles</div>
            <div className="grid grid-cols-2 gap-2">
              {HARDWARE_PROFILES.map((profile) => {
                const isSelected = runtimeConfig.profileId === profile.id;
                return (
                  <button
                    key={profile.id}
                    type="button"
                    onClick={() => {
                      const next = createRuntimeConfigFromProfile(profile.id);
                      onChangeConfig(next);
                      onRefreshHealth(next.baseUrl);
                    }}
                    className={`rounded-xl border p-3 text-left transition ${
                      isSelected
                        ? "border-amber-400/60 bg-amber-500/15"
                        : "border-amber-100/10 bg-[#120f0d] hover:border-amber-200/25"
                    }`}
                  >
                    <div className="text-xs font-semibold text-amber-50">{profile.label}</div>
                    <div className="mt-0.5 text-[11px] text-stone-400">{profile.subtitle}</div>
                    <div className="mt-1.5 font-mono text-[10px] text-amber-300/80">
                      {profile.recommendedModel}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-3">
            <div>
              <div className="mb-1 flex items-center justify-between">
                <label htmlFor={endpointInputId} className="text-xs font-medium text-stone-300">
                  Local OpenAI-Compatible Endpoint
                </label>
                <button
                  type="button"
                  onClick={() => onRefreshHealth(runtimeConfig.baseUrl)}
                  className="flex items-center gap-1 text-[11px] text-amber-300 hover:text-amber-200"
                >
                  <RefreshCw className={`h-3 w-3 ${isCheckingHealth ? "animate-spin" : ""}`} />
                  Test Connection
                </button>
              </div>
              <input
                id={endpointInputId}
                type="text"
                value={runtimeConfig.baseUrl}
                onChange={(event) =>
                  onChangeConfig({ ...runtimeConfig, baseUrl: event.target.value })
                }
                className="w-full rounded-lg border border-amber-100/15 bg-[#100d0b] px-3 py-2 font-mono text-xs text-amber-50 outline-none focus:border-amber-400/60"
              />
              {runtimeHealth && (
                <div
                  className={`mt-1.5 text-[11px] ${
                    runtimeHealth.connected ? "text-emerald-300" : "text-rose-300"
                  }`}
                >
                  {runtimeHealth.connected
                    ? `Connected — ${runtimeHealth.models.length} local model(s) ready`
                    : (runtimeHealth.error ?? "Not connected")}
                </div>
              )}
            </div>

            <div>
              <label
                htmlFor={modelInputId}
                className="mb-1 block text-xs font-medium text-stone-300"
              >
                Model Tag
              </label>
              <div className="flex gap-2">
                <input
                  id={modelInputId}
                  type="text"
                  value={runtimeConfig.model}
                  onChange={(event) =>
                    onChangeConfig({ ...runtimeConfig, model: event.target.value })
                  }
                  className="flex-1 rounded-lg border border-amber-100/15 bg-[#100d0b] px-3 py-2 font-mono text-xs text-amber-50 outline-none focus:border-amber-400/60"
                />
                {runtimeHealth && runtimeHealth.models.length > 0 && (
                  <select
                    value={runtimeConfig.model}
                    onChange={(event) =>
                      onChangeConfig({ ...runtimeConfig, model: event.target.value })
                    }
                    className="max-w-44 rounded-lg border border-amber-100/15 bg-[#100d0b] px-2 py-2 text-xs text-amber-100 outline-none"
                  >
                    <option value={runtimeConfig.model}>Installed...</option>
                    {runtimeHealth.models.map((modelId) => (
                      <option key={modelId} value={modelId}>
                        {modelId}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor={contextWindowInputId}
                  className="mb-1 block text-xs font-medium text-stone-300"
                >
                  Context Window ({Math.round(runtimeConfig.contextWindow / 1024)}K)
                </label>
                <input
                  id={contextWindowInputId}
                  type="range"
                  min={8192}
                  max={131072}
                  step={8192}
                  value={runtimeConfig.contextWindow}
                  onChange={(event) =>
                    onChangeConfig({
                      ...runtimeConfig,
                      contextWindow: Number(event.target.value),
                    })
                  }
                  className="w-full accent-amber-400"
                />
              </div>

              <div>
                <label
                  htmlFor={temperatureInputId}
                  className="mb-1 block text-xs font-medium text-stone-300"
                >
                  Temperature ({runtimeConfig.temperature.toFixed(2)})
                </label>
                <input
                  id={temperatureInputId}
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={runtimeConfig.temperature}
                  onChange={(event) =>
                    onChangeConfig({
                      ...runtimeConfig,
                      temperature: Number(event.target.value),
                    })
                  }
                  className="w-full accent-amber-400"
                />
              </div>
            </div>

            <label className="flex items-center justify-between rounded-xl border border-amber-100/10 bg-[#120f0d] px-3 py-2.5">
              <div>
                <div className="text-xs font-medium text-amber-50">
                  Fast Direct Mode (Suppress Overthinking)
                </div>
                <div className="text-[11px] text-stone-400">
                  Passes think=false to supported local models so responses stay snappy.
                </div>
              </div>
              <input
                type="checkbox"
                checked={runtimeConfig.disableThinking}
                onChange={(event) =>
                  onChangeConfig({
                    ...runtimeConfig,
                    disableThinking: event.target.checked,
                  })
                }
                className="h-4 w-4 accent-amber-400"
              />
            </label>
          </div>

          <div className="rounded-xl border border-emerald-400/20 bg-emerald-500/5 p-3">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-300">
              <Shield className="h-3.5 w-3.5" />
              Work-Machine Security Guardrails (Enforced in Rust)
            </div>
            <ul className="mt-1.5 list-disc space-y-1 pl-4 text-[11px] text-stone-300">
              <li>Loopback-only LLM runtime & internal browser URLs (zero cloud exfiltration).</li>
              <li>
                Workspace path jail + denylist blocking .env, .pem, .key, SSH & credential files.
              </li>
              <li>
                Destructive/exfiltration shell patterns hard-blocked; high-risk commands always
                require approval.
              </li>
              <li>Every file edit records an automatic snapshot for one-click undo.</li>
            </ul>
          </div>
        </div>

        <div className="flex justify-end border-t border-amber-100/10 px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg bg-amber-500 px-4 py-1.5 text-xs font-semibold text-[#16110d] transition hover:bg-amber-400"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
