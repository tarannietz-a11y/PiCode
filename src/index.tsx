import { render, useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/solid";
import { createSignal, For, onMount, Show } from "solid-js";
import { listModels, streamChat, type OllamaMessage } from "./ollama";

const OLLAMA_URL = (process.env.PICODE_OLLAMA_URL ?? "http://127.0.0.1:11434").replace(/\/+$/, "");
const CONTEXT_LENGTH = Number.parseInt(process.env.PICODE_CONTEXT ?? "8192", 10);
const MIN_WIDTH = 80;
const MIN_HEIGHT = 24;
const SYSTEM_MESSAGE: OllamaMessage = {
  role: "system",
  content: "Antworte standardmäßig auf Deutsch. Sei präzise, hilfreich und möglichst knapp.",
};

interface ChatLine {
  id: string;
  role: "user" | "assistant";
  content: string;
}

function App() {
  const renderer = useRenderer();
  const terminal = useTerminalDimensions();

  const [models, setModels] = createSignal<string[]>([]);
  const [selectedModel, setSelectedModel] = createSignal("");
  const [chat, setChat] = createSignal<ChatLine[]>([]);
  const [conversation, setConversation] = createSignal<OllamaMessage[]>([SYSTEM_MESSAGE]);
  const [draft, setDraft] = createSignal("");
  const [status, setStatus] = createSignal("Verbinde mit Ollama …");
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [modelPickerOpen, setModelPickerOpen] = createSignal(false);

  const isTooSmall = () =>
    terminal().width < MIN_WIDTH || terminal().height < MIN_HEIGHT;

  async function refreshModels() {
    try {
      const available = await listModels(OLLAMA_URL);
      setModels(available);

      if (!selectedModel() && available.length > 0) {
        setSelectedModel(available[0]!);
      } else if (selectedModel() && !available.includes(selectedModel())) {
        setSelectedModel(available[0] ?? "");
      }

      setStatus(available.length > 0 ? "Ollama verbunden" : "Keine lokalen Modelle gefunden");
      setError("");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setStatus("Ollama nicht erreichbar");
      setError(message);
    }
  }

  onMount(() => {
    void refreshModels();
  });

  useKeyboard((key) => {
    if (key.name === "escape" && modelPickerOpen()) {
      setModelPickerOpen(false);
      return;
    }

    if (key.name === "c" && key.ctrl) {
      renderer.destroy();
    }
  });

  function selectModel(name: string) {
    setSelectedModel(name);
    setModelPickerOpen(false);
    setStatus(`Modell: ${name}`);
    setError("");
  }

  async function handleSubmit(rawValue: string) {
    const value = rawValue.trim();
    if (!value || busy()) return;

    setDraft("");

    if (value === "/models") {
      await refreshModels();
      setModelPickerOpen(true);
      return;
    }

    if (value.startsWith("/model ")) {
      const requested = value.slice("/model ".length).trim();
      const match = models().find((name) => name === requested);
      if (match) {
        selectModel(match);
      } else {
        setError(`Modell nicht gefunden: ${requested}. Nutze /models.`);
      }
      return;
    }

    if (value === "/clear") {
      setChat([]);
      setConversation([SYSTEM_MESSAGE]);
      setError("");
      setStatus("Gesprächskontext zurückgesetzt");
      return;
    }

    if (value === "/help") {
      setChat((previous) => [
        ...previous,
        {
          id: crypto.randomUUID(),
          role: "assistant",
          content:
            "Befehle:\n/models  Modelle anzeigen und auswählen\n/model NAME  Modell direkt auswählen\n/clear  Gesprächskontext zurücksetzen\n/help  Hilfe anzeigen\n/exit  PiCode beenden",
        },
      ]);
      return;
    }

    if (value === "/exit") {
      renderer.destroy();
      return;
    }

    if (!selectedModel()) {
      setError("Kein Modell ausgewählt. Nutze /models.");
      return;
    }

    setModelPickerOpen(false);
    setError("");
    setBusy(true);
    setStatus(`Generiere mit ${selectedModel()} …`);

    const userMessage: OllamaMessage = { role: "user", content: value };
    const requestMessages = [...conversation(), userMessage];
    setConversation(requestMessages);

    const assistantId = crypto.randomUUID();
    setChat((previous) => [
      ...previous,
      { id: crypto.randomUUID(), role: "user", content: value },
      { id: assistantId, role: "assistant", content: "" },
    ]);

    try {
      const answer = await streamChat({
        baseUrl: OLLAMA_URL,
        model: selectedModel(),
        messages: requestMessages,
        contextLength: CONTEXT_LENGTH,
        onToken: (token) => {
          setChat((previous) =>
            previous.map((line) =>
              line.id === assistantId ? { ...line, content: line.content + token } : line,
            ),
          );
        },
      });

      setConversation([...requestMessages, { role: "assistant", content: answer }]);
      setStatus(`Bereit · ${selectedModel()}`);
      if (!answer) {
        setError("Das Modell hat keinen Antworttext zurückgegeben.");
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setChat((previous) =>
        previous.map((line) =>
          line.id === assistantId ? { ...line, content: `Fehler: ${message}` } : line,
        ),
      );
      setStatus("Anfrage fehlgeschlagen");
      setError(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Show
      when={!isTooSmall()}
      fallback={
        <box
          width="100%"
          height="100%"
          flexDirection="column"
          justifyContent="center"
          alignItems="center"
          padding={2}
          gap={1}
        >
          <text fg="#BF616A">Terminalfenster zu klein</text>
          <text fg="#ECEFF4">
            Aktuelle Größe: {terminal().width} × {terminal().height} Zeichen
          </text>
          <text fg="#A3BE8C">
            Benötigte Mindestgröße: {MIN_WIDTH} × {MIN_HEIGHT} Zeichen
          </text>
          <text fg="#AAB4C5">Vergrößere das Terminalfenster und starte PiCode erneut.</text>
        </box>
      }
    >
      <box width="100%" height="100%" flexDirection="column" padding={1} gap={1}>
        <box
          border
          borderStyle="rounded"
          borderColor="#5E81AC"
          padding={1}
          flexDirection="row"
          justifyContent="space-between"
        >
          <text fg="#88C0D0">PiCode</text>
          <text fg="#A3BE8C">{selectedModel() || "Kein Modell"} · LOCAL</text>
        </box>

        <Show
          when={!modelPickerOpen()}
          fallback={
            <box border borderStyle="rounded" borderColor="#5E81AC" padding={1} flexGrow={1} flexDirection="column" gap={1}>
              <text fg="#88C0D0">Lokale Ollama-Modelle auswählen</text>
              <Show
                when={models().length > 0}
                fallback={<text fg="#EBCB8B">Keine Modelle gefunden. Prüfe, ob Ollama läuft.</text>}
              >
                <select
                  focused
                  width="100%"
                  height={Math.max(4, Math.min(12, terminal().height - 13))}
                  options={models().map((name) => ({
                    name,
                    description: name === selectedModel() ? "Aktuell ausgewählt" : "Lokales Ollama-Modell",
                    value: name,
                  }))}
                  onSelect={(_index, option) => {
                    if (typeof option?.value === "string") {
                      selectModel(option.value);
                    }
                  }}
                  showDescription={false}
                  wrapSelection
                />
              </Show>
              <text fg="#AAB4C5">↑/↓ auswählen · Enter bestätigen · Esc schließen</text>
            </box>
          }
        >
          <scrollbox
            flexGrow={1}
            flexBasis={0}
            border
            borderStyle="rounded"
            borderColor="#4C566A"
            padding={1}
            stickyScroll
            stickyStart="bottom"
          >
            <Show when={chat().length === 0}>
              <box padding={1} gap={1}>
                <text fg="#88C0D0">Willkommen bei PiCode</text>
                <text fg="#AAB4C5">Lokaler KI-Chat mit Ollama.</text>
                <text fg="#AAB4C5">Nutze /models, um ein Modell auszuwählen.</text>
              </box>
            </Show>
            <For each={chat()}>
              {(line) => (
                <box flexDirection="column" padding={1} gap={1}>
                  <text fg={line.role === "user" ? "#88C0D0" : "#A3BE8C"}>
                    {line.role === "user" ? "Du" : "Assistant"}
                  </text>
                  <text fg="#ECEFF4">{line.content || (busy() ? "…" : "")}</text>
                </box>
              )}
            </For>
          </scrollbox>
        </Show>

        <Show when={error()}>
          <text fg="#BF616A">{error()}</text>
        </Show>

        <box border borderStyle="rounded" borderColor="#5E81AC" padding={1}>
          <input
            focused={!busy() && !modelPickerOpen()}
            value={draft()}
            placeholder={busy() ? "Modell antwortet …" : "Nachricht eingeben oder /help"}
            onInput={setDraft}
            onSubmit={(value) => void handleSubmit(value)}
            width="100%"
          />
        </box>

        <box flexDirection="row" justifyContent="space-between">
          <text fg={busy() ? "#EBCB8B" : "#A3BE8C"}>
            {busy() ? "● Modell arbeitet" : `● ${status()}`}
          </text>
          <text fg="#AAB4C5">
            /models · /clear · /help · {terminal().width}×{terminal().height}
          </text>
        </box>
      </box>
    </Show>
  );
}

render(() => <App />, {
  targetFps: 30,
  exitOnCtrlC: true,
});
