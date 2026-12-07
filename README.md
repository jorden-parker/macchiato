# Macchiato

**Macchiato** is a local-first, full-stack AI coding studio built with **Tauri v2**, **React**, **TypeScript**, and **Rust** for Apple Silicon Macs. It runs 100% on-device against local OpenAI-compatible inference servers (`Ollama`, `mlx_lm.server`, or `llama-server`) with workspace stack detection, diff-reviewed edits, integrated command execution, and a built-in localhost preview browser.

---

## Quick Start

### Prerequisites

- macOS on Apple Silicon (M1 / M2 / M3 / M4)
- **Node.js** + **pnpm**
- **Rust** toolchain (`rustup` / `cargo`) for Tauri v2
- A local LLM server (default: [Ollama](https://ollama.com))

### 1. Pull & Start a Local Coding Model

You can manage your local model server directly inside **Macchiato → Settings → Local Runtime & Security** using the one-click **Local Model Runtime Launcher** (which detects installed runtimes, lets you **Start / Stop Server**, **Pull Model** for Ollama, and inspect live server logs), or use the `pnpm llm:*` scripts from your terminal.

Choose the profile matching your Mac:

#### M1 (16GB) — Personal

Fast 7B coding model with a 16K context window (`qwen2.5-coder:7b`):

```bash
pnpm llm:pull:personal
pnpm llm:ollama
```

#### M4 Pro (48GB) — Work

30B MoE coding model with a 64K context window (`qwen3-coder:30b`):

```bash
pnpm llm:pull:work
pnpm llm:ollama
```

`pnpm llm:ollama` starts Ollama on `http://127.0.0.1:11434` with Flash Attention and `q8_0` KV cache enabled.

### 2. Install Dependencies & Run Macchiato

```bash
pnpm install
pnpm tauri:dev
```

To create a production macOS `.app` / `.dmg` bundle:

```bash
pnpm tauri:build
```

To run frontend unit tests:

```bash
pnpm test
```

---

## Local Runtime & `mlx_lm.server` / `llama-server`

Macchiato includes built-in hardware profiles and a **Local Model Runtime Launcher** in **Settings → Local Runtime & Security**:

- **Installed Runtime Detection**: Automatically detects `ollama`, `mlx_lm.server`, and `llama-server` on your Mac.
- **Start / Stop Server**: Launches or stops the selected loopback-bound (`127.0.0.1`) runtime right from the Settings dialog with live streaming logs.
- **Pull Model (Ollama)**: Pulls the configured Ollama model directly without leaving the app.

If you prefer running direct local servers on `http://127.0.0.1:8080/v1` from a terminal:

### Pure MLX (`mlx_lm.server`)

For peak Apple Silicon throughput using 4-bit MLX models:

```bash
pip install mlx-lm
pnpm llm:mlx
```

Or run `mlx_lm.server --model mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit --host 127.0.0.1 --port 8080` and select the **Pure MLX Server** profile in Settings (`http://localhost:8080/v1`).

### llama.cpp (`llama-server`)

For custom GGUF quantizations:

```bash
LLAMA_MODEL_PATH=/path/to/qwen3-coder-30b.gguf pnpm llm:llama
```

Or set the GGUF model path in **Settings → Local Runtime & Security** under the **llama.cpp Server** profile (`http://localhost:8080/v1`) to start `llama-server` with one click, and customize the model tag, context window, max tokens, and temperature directly in the dialog.

---

## Built-in Work-Machine Security Guardrails

Macchiato enforces strict local-only safety boundaries in the Rust backend (`src-tauri/src/security.rs`, `src-tauri/src/tools.rs`, and `src-tauri/src/workspace.rs`) so it is safe to run on corporate/work laptops:

- **Loopback-Only Network Enforcement**: Both LLM runtime endpoints and the internal preview browser only accept `http://` or `https://` URLs targeting `localhost`, `127.0.0.1`, or `::1`. Remote API endpoints and external URLs are hard-blocked.
- **Secret File Denylist**: Workspace file reads and writes block sensitive files such as `.env`, `.env.*` (while permitting `.env.example`, `.env.sample`, and `.env.template`), `.npmrc`, `.netrc`, `.pypirc`, SSH keys (`id_rsa`, `id_ed25519`, `id_ecdsa`), `credentials.json`, `service-account.json`, `*secret*.json|yaml|yml`, and key/certificate extensions (`.pem`, `.key`, `.p12`, `.pfx`, `.keystore`, `.jks`).
- **Shell Command Classifier**: Every shell command is classified before execution:
  - **Blocked**: Destructive patterns (`rm -rf /`, `rm -rf ~`, `sudo `, `mkfs.`, `dd if=`, `git push --force`, `~/.ssh`, `~/.aws`, `/etc/passwd`, `/etc/shadow`) and remote pipe-to-shell commands (`curl ... | sh` / `bash` / `zsh`).
  - **Requires Explicit Approval**: High-risk commands (`curl `, `wget `, `ssh `, `scp `, `rsync `, `nc `, `git push`, `npm publish`, `pnpm publish`, `rm -rf`, `chmod `, `chown `, `killall `) always pause for manual user confirmation, even in auto-approve mode.
  - **Safe**: Standard local build, lint, and test commands (e.g., `pnpm test`, `cargo check`).
- **One-Click Snapshot Undo**: Every applied file edit records an in-memory `FileSnapshot` with the file's previous content (or `null` for newly created files). You can revert any change—restoring the prior contents or removing a newly created file—with a single click via `restore_edit_snapshot`.
