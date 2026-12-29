# Light Harness Legacy

**Maintenance candidate (native Windows/macOS acceptance pending):** `v1.0.5` (`legacy-v1.0.5`). Zero runtime dependencies. Node.js **23.6 or newer** is required for native TypeScript execution.

A small terminal agent for local OpenAI-compatible models: LM Studio, llama.cpp, Ollama, or another chat-completions endpoint. The agent has five built-in tools: `read_file`, `write_file`, `edit_file`, `run_shell`, and `web_search`. File tools are confined to the launch directory. Shell commands require an explicit interactive confirmation. Web destinations are DNS-checked and pinned to public addresses; web page contents are treated as untrusted data.

## Install

Download and extract **`light-harness-legacy-v1.0.5.zip`** from the candidate handoff or the GitHub Releases page after publication. Verify it against the adjacent `.sha256` file when available.

**Windows PowerShell** (run from the extracted folder):

```powershell
.\scripts\install.ps1
light-harness-legacy
```

If PowerShell blocks the installer, invoke it without changing the machine-wide execution policy:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

**Linux/macOS:**

```sh
chmod +x scripts/install.sh
./scripts/install.sh
light-harness-legacy
```

To run without installing, use `scripts/run.ps1 "your question"` or `./scripts/run.sh "your question"`. Non-interactive calls accept a positional question; piped input can contain multiple requests. Use an interactive terminal for `run_shell` confirmation. The historical `harness` command is retained as an alias and may conflict with another installation.

Uninstall with `scripts/uninstall.ps1` or `scripts/uninstall.sh`; `npm unlink -g light-harness-legacy` also works. The compatibility alias is removed while `~/.harness/config.json` is left intact. The command uses `npm link`, so keep the extracted application folder in a stable location.

## First run and configuration

The interactive first-run wizard selects a backend, server URL, and model. The user configuration is `~/.harness/config.json`; override it with `HARNESS_CONFIG` or `HARNESS_CONFIG_DIR`. Configuration writes are atomic and private where filesystem permissions support it. The API key is not included in ordinary setting updates, and changing servers does not carry a saved key to the new origin.

Common environment variables (environment settings take priority over the configuration file):

| Variable             | Meaning                                                   |
| -------------------- | --------------------------------------------------------- |
| `HARNESS_PROVIDER`   | `mock`, `openai`, `lmstudio`, `ollama`, or `strata`       |
| `HARNESS_BASE_URL`   | HTTP(S) OpenAI-compatible API base URL                    |
| `HARNESS_MODEL`      | Model identifier                                          |
| `HARNESS_API_KEY`    | Explicit API key for the configured server                |
| `HARNESS_CTX`        | Positive context window in tokens; `0` disables the limit |
| `HARNESS_MAX_TOKENS` | Explicit generation token limit                           |
| `HARNESS_MAX_STEPS`  | Maximum agent steps                                       |
| `HARNESS_STREAM=0`   | Disable response streaming                                |
| `HARNESS_PLAIN=1`    | Force the line-based interface                            |

Commands: `/help`, `/clear`, `/reset`, `/model`, `/status`, `/reasoning`, `/tools`, `/history`, `/set key value`, `/exit`. Use **Alt+Enter** for a newline and **Ctrl+C** to cancel generation. A `run_shell` action is never auto-approved; in a non-interactive pipe it is rejected.

## Test and maintain

From the complete source export (not the small application ZIP):

```sh
npm test                 # unit and regression suite
npm run poke             # isolated 21-step mock TUI journey
npm run visual           # TUI snapshots in a terminal emulator
npm run test:live         # configured real server; web search is reported separately
node scripts/smoke.mjs   # verify the runnable CLI
```

Release ZIPs are built with Python 3 and no Python packages:

```sh
python scripts/release.py
```

The source-only files include tests, experimental tools, and release automation. The application archive has a smoke-test command instead of the full source test/development commands. Neither archive contains API keys, user configuration, live-test reports, or dependencies.

## Security and support

Do not commit API keys, `.env` files, local model output, user config, or `live-report.json`. Report reproducible bugs with the version, Node version, operating system, sanitized logs, and steps to reproduce. Never include secrets.

Legacy is maintained for fixes, security, and compatibility. New product features belong in the separately maintained Light Harness release.
