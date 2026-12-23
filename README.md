# PiCode

A lightweight, local-first Ollama chat TUI for Raspberry Pi and Linux.

PiCode uses TypeScript, Bun, SolidJS and OpenTUI. It talks directly to Ollama's native HTTP API; no cloud API, OpenCode server or proxy is required.

## Requirements

- Linux ARM64 or x86_64
- Bun 1.3.14 or newer
- Ollama running locally
- At least one model pulled with Ollama

## Install

```bash
git clone https://github.com/tarannietz-a11y/PiCode.git
cd PiCode
bun install
bun run start
```

For development with automatic restarts:

```bash
bun run dev
```

To automatically fast-forward from the configured GitHub upstream branch while developing, open a **second terminal** in the repository and run:

```bash
bun run sync
```

The sync watcher checks every 15 seconds by default. Change the interval with `PICODE_SYNC_INTERVAL=30 bun run sync`. It only updates when the working tree is clean and the remote can be applied as a fast-forward; local edits and divergent commits are never reset or overwritten. Stop it with Ctrl+C. Run this only for a repository and code you trust, because pulled source changes are then executed by the development watcher.

Type-check the project:

```bash
bun run typecheck
```

## Usage

- Type a message and press Enter to chat. Long prompts wrap automatically in the multiline composer; Enter submits the prompt.
- Your prompts appear in separate bordered boxes in the conversation.
- Press Up in an empty composer to edit the latest prompt; use Up/Down to move through prompt history, Enter to replace that turn and regenerate, or Escape to cancel.
- Type `/` to open an alphabetically sorted command list; four suggestions are visible at a time. Commands entered while a response is generating are queued and run after that response finishes.
- Use Up/Down to scroll through suggestions, Tab to complete the selected command, and Enter to select it (press Enter again to run a command selected from a bare `/`).
- Type `/models` to open the interactive local model picker.
- Use Up/Down and Enter to select a model; Escape closes the picker.
- Type `/model MODEL_NAME` to select a model by its exact Ollama name.
- Type `/new [TITLE]` to create a chat and `/chats` to switch between saved chats.
- Type `/context` to pick a context size within the selected model's architecture limit and the current RAM budget, or `/context NUMBER` to set a custom value within the same limit. The picker displays model maximum, currently available RAM and the estimated KV-cache budget. PiCode reserves at least 1 GiB or 18% of physical RAM for the OS and other processes, accounts for the model's installed size when it is not loaded, and estimates FP16 KV-cache memory from the model architecture when available. This is a conservative estimate, not an absolute guarantee against out-of-memory conditions; if architecture metadata is unavailable, PiCode falls back to a 4K model limit and a conservative per-token cache estimate.
- Type `/system` to edit the active chat's multiline system prompt; Ctrl+S saves it and Escape discards changes. Use `/system reset` to load the built-in default into the editor.
- The model can call the built-in `questions` tool to ask up to five structured project questions. It chooses per question whether one answer or multiple answers are allowed; use the focused list and Enter for a single choice. For multiple choice, Enter toggles each option and a final `Auswahl übernehmen` entry confirms the selection; press O for a custom answer.
- Type `/compact` to compact the older conversation manually; automatic compaction prepares a summary in the background near 72% of the configured context estimate.
- Type `/clear` to clear the current chat's conversation context.
- Type `/help` to show available commands.
- Press `Esc` twice quickly while the model is generating to interrupt it; the partial answer is kept.
- Type `/exit` or press Ctrl+C to quit.

The system prompt asks models to use Markdown when it improves readability, while keeping short conversational replies plain. Assistant responses are rendered as Markdown, including headings, bold and italic text, lists, links, block quotes, tables and fenced code blocks. Markdown is rendered while tokens arrive, so formatting appears during generation rather than only after the response is complete. Code fences are displayed as code blocks; syntax coloring is available for languages supported by the installed OpenTUI Tree-sitter grammars.

Chats are stored locally in `$XDG_DATA_HOME/picode/picode.json` (or `~/.local/share/picode/picode.json` when `XDG_DATA_HOME` is not set). Each chat keeps its own title, model, visible messages and compacted model context. The active chat and per-model context settings are restored on startup. The data file is written atomically with owner-only file permissions.

## Text selection and clipboard

OpenTUI's mouse text selection is enabled for chat messages. When a selection is completed, PiCode writes to the local system clipboard through the native Wayland/X11 backend when available, with terminal OSC 52 as a fallback. A notification appears in the upper-right corner and reports clipboard failures.

## Response details

Below each generated assistant response, PiCode displays the exact Ollama model used for that answer. It also shows model load time, generation time, generation rate, total request duration and, when available, the completion token count.

## Terminal size

PiCode requires a terminal of at least **80 columns × 24 rows**. If the terminal is smaller, PiCode displays a full-screen warning showing both the current and required dimensions instead of rendering a clipped chat interface.

## Ollama configuration

By default, PiCode connects to:

```text
http://127.0.0.1:11434
```

Override the Ollama URL or context length with environment variables:

```bash
PICODE_OLLAMA_URL=http://127.0.0.1:11434 PICODE_CONTEXT=8192 PICODE_COMPACTION_KEEP_TOKENS=2048 bun run start
```

The default context length is 8192 tokens, but the effective value is clamped to the selected model's current estimated safe limit. `/context` offers only values that fit the model metadata and current RAM estimate; custom values through `/context NUMBER` are checked against the same limit. The chosen context length is saved separately per model and sent as Ollama's `num_ctx` option. Larger context windows consume more RAM.

Use `/new [TITLE]` to create another chat and `/chats` to switch between saved chats. `/compact` manually summarizes the older conversation. PiCode starts a background compaction after a completed response when its rough character-based token estimate reaches 72% of the configured context window; if a saved session is already over the threshold, the next request performs the compaction before generation. The summary is a structured handoff with Objective, Decisions, Completed work, Active work, Blockers, Next move and Relevant files. Later compactions fold the previous summary together with the newer older-history segment, so earlier checkpoints are carried forward rather than dropped. The recent tail stays verbatim, and the current user request is appended after the checkpoint as pending work. Its target size defaults to 25% of the context window (clamped to 256–2,048 tokens) and can be overridden with `PICODE_COMPACTION_KEEP_TOKENS`; the value is clamped to at most 75% of the configured context to leave room for the summary and next prompt. The original visible chat remains available. Prompts before the compaction boundary are kept visible but cannot be edited against the compacted context. The Questions tool sends plain-text tool messages to Ollama. File attachments and file-oriented tools are not implemented yet, so attachment summarization and large tool-output trimming are not applicable. Native provider compaction is not exposed by Ollama's chat API.

Before each chat request, PiCode checks the selected model's thinking metadata via Ollama's `/api/show`. Thinking is enabled at the model's default level (or the lowest available level when no default is advertised) only when supported. Thinking appears as a yellow, clickable `Thinking ...` row; expanding it reveals the model-provided thinking text in grey, separately from the final answer. When you switch models, PiCode first asks Ollama to unload the previously used model and only then allows the next model to load.

## Current scope (0.1.x)

- OpenTUI + SolidJS terminal interface
- Terminal-size guard with current and minimum dimensions
- Local model discovery through Ollama
- Interactive `/models` picker and inline slash-command suggestions
- Streaming chat through Ollama's native `/api/chat` endpoint
- Persistent local chat sessions with per-model context settings
- Automatic and manual conversation compaction with a retained recent message tail
- Editable prompt history with turn replacement and regeneration
- Expandable model-provided Thinking output, separate from the final answer
- Native Ollama tool calling with an interactive project-questions tool
- Automatic copy-on-selection using the native clipboard with a transient toast
- Per-response tokens/second, duration and completion-token metrics
- `/new`, `/chats`, `/context`, `/system`, `/compact`, `/model`, `/clear`, `/help` and `/exit` commands

Agent tools and project editing capabilities are the next planned development stage.

## License

MIT. See [LICENSE](LICENSE).
