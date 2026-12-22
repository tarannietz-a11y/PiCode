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

Type-check the project:

```bash
bun run typecheck
```

## Usage

- Type a message and press Enter to chat.
- Your prompts appear in separate bordered boxes in the conversation.
- Press Up in an empty composer to edit the latest prompt; use Up/Down to move through prompt history, Enter to replace that turn and regenerate, or Escape to cancel.
- Type `/` to open an alphabetically sorted command list; four suggestions are visible at a time.
- Use Up/Down to scroll through suggestions, Tab to complete the selected command, and Enter to select it (press Enter again to run a command selected from a bare `/`).
- Type `/models` to open the interactive local model picker.
- Use Up/Down and Enter to select a model; Escape closes the picker.
- Type `/model MODEL_NAME` to select a model by its exact Ollama name.
- Type `/clear` to clear the current conversation context.
- Type `/help` to show available commands.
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
PICODE_OLLAMA_URL=http://127.0.0.1:11434 PICODE_CONTEXT=8192 bun run start
```

The default context length is 8192 tokens. Use `/context` to choose 2048, 4096, 8192, 16384 or 32768 tokens, or set a custom value with `/context NUMBER` (1024–32768). The chosen context length is saved separately per model and sent as Ollama's `num_ctx` option. Larger context windows consume more RAM.

Use `/new [TITLE]` to create another chat and `/chats` to switch between saved chats. `/compact` manually summarizes the older conversation. PiCode also starts automatic compaction when its rough character-based token estimate reaches 72% of the configured context window. Compaction replaces older turns in the model context with a structured summary and retains a recent tail verbatim; the original visible chat remains available. Prompts before the compaction boundary are kept visible but cannot be edited against the compacted context.

The default context length is 8192 tokens. Before each chat request, PiCode checks the selected model's thinking metadata via Ollama's `/api/show`. Thinking is enabled at the model's default level (or the lowest available level when no default is advertised) only when supported. Thinking chunks are rendered separately from the final assistant answer. If the endpoint is unavailable or the model does not advertise thinking support, PiCode uses the model default and reports the detected status. When you switch models, PiCode first asks Ollama to unload the previously used model and only then allows the next model to load.

## Current scope (0.1.x)

- OpenTUI + SolidJS terminal interface
- Terminal-size guard with current and minimum dimensions
- Local model discovery through Ollama
- Interactive `/models` picker and inline slash-command suggestions
- Streaming chat through Ollama's native `/api/chat` endpoint
- Conversation context maintained during the current session
- Editable prompt history with turn replacement and regeneration
- Automatic copy-on-selection using OSC 52, with a transient toast
- Per-response tokens/second, duration and completion-token metrics
- `/model`, `/clear`, `/help` and `/exit` commands

Agent tools, persistent sessions, project context and editing capabilities are intentionally not part of this first version.

## License

MIT. See [LICENSE](LICENSE).
