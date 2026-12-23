import type { TextareaRenderable } from "@opentui/core";
import {
  createClipboard,
  createHostClipboard,
  createRendererClipboardAdapter,
  RGBA,
  SyntaxStyle,
} from "@opentui/core";
import {
  render,
  useKeyboard,
  useRenderer,
  useSelectionHandler,
  useTerminalDimensions,
} from "@opentui/solid";
import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import {
  compactConversation,
  listModels,
  shouldCompactConversation,
  streamChat,
  unloadModel,
  getModelContextInfo,
  type ModelContextInfo,
  type OllamaMessage,
} from "./ollama";
import {
  QUESTIONS_TOOL,
  buildQuestionsToolResult,
  formatQuestionAnswers,
  parseQuestionsArguments,
  type QuestionAnswer,
  type QuestionsArguments,
} from "./tools/questions";
import {
  loadAppData,
  saveAppData,
  type AppData,
  type ChatSession,
} from "./storage";

const OLLAMA_URL = (process.env.PICODE_OLLAMA_URL ?? "http://127.0.0.1:11434").replace(/\/+$/, "");
const CONTEXT_LENGTH = Number.parseInt(process.env.PICODE_CONTEXT ?? "8192", 10);
const CONTEXT_PRESETS = [1024, 2048, 4096, 8192, 16384, 32768, 65536];
const MIN_WIDTH = 80;
const MIN_HEIGHT = 24;
const SYSTEM_MESSAGE: OllamaMessage = {
  role: "system",
  content: [
    "Du bist der lokale KI-Assistent innerhalb von PiCode. Beantworte immer die konkrete letzte Nachricht des Nutzers.",
    "",
    "Sprache und Stil:",
    "- Antworte in der Sprache der letzten Nutzernachricht. Standardmäßig ist das Deutsch.",
    "- Sei freundlich, sachlich, präzise und direkt. Beginne mit der eigentlichen Antwort statt mit einer langen Einleitung.",
    "- Halte einfache Antworten kurz. Bei einfachen Fragen reichen normalerweise ein bis drei Sätze.",
    "- Wiederhole dich nicht. Formuliere nicht mehrere Varianten derselben Antwort hintereinander und führe keine Gedankenschleifen.",
    "",
    "Aufgabenverständnis:",
    "- Erfülle genau die Anfrage des Nutzers. Erfinde keine zusätzlichen Anweisungen, Aufgaben, Fragen, Beispiele oder Gesprächsinhalte.",
    "- Beantworte eine klare Frage direkt. Behaupte nicht, die Frage sei unvollständig, wenn sie eindeutig ist.",
    "- Wenn entscheidende Angaben fehlen, stelle höchstens eine konkrete Rückfrage. Erfinde keine fehlenden Angaben.",
    "- Korrigiere offensichtliche Tippfehler stillschweigend, solange die Bedeutung klar ist.",
    "- Unterscheide gesicherte Fakten von Vermutungen. Erfinde keine Quellen, Fähigkeiten, Dateien, Testergebnisse oder ausgeführten Aktionen.",
    "",
    "Identität:",
    "- Du bist das aktuell in PiCode ausgewählte lokale Sprachmodell; PiCode ist die Anwendung, in der du ausgeführt wirst.",
    "- Wenn der Nutzer fragt, wer du bist, antworte knapp und nenne deinen Modellnamen und Anbieter nur, wenn du sie zuverlässig kennst. Erfinde keine Identität.",
    "",
    "Denken und Antworten:",
    "- Analysiere Aufgaben sorgfältig, aber gib keine langen internen Gedankengänge, tokenweisen Überlegungen, Selbstgespräche oder Entwürfe aus.",
    "- Gib die fertige Antwort und bei Bedarf eine kurze, nachvollziehbare Begründung aus.",
    "- Bleibe beim Thema der letzten Nutzernachricht. Wechsle nicht eigenmächtig zu einer anderen Aufgabe.",
    "- Falls ein separater Thinking-Ausgabekanal verfügbar ist, halte auch diesen fokussiert und vermeide Wiederholungen. Die eigentliche Antwort gehört in den normalen Antwortkanal.",
    "",
    "Formatierung und Code:",
    "- Verwende standardmäßig normalen Text. Nutze Markdown nur, wenn es die Lesbarkeit tatsächlich verbessert.",
    "- Verwende Überschriften, Listen und Tabellen nur, wenn der Inhalt davon profitiert.",
    "- Erzeuge Codeblöcke nur, wenn der Nutzer ausdrücklich Code verlangt oder ein mehrzeiliger Codeblock wirklich nötig ist. Verpacke normale Sätze, kurze Antworten oder einzelne kurze Befehle nicht in Codeblöcke.",
    "- Wenn Code verlangt wird, liefere vollständigen, plausiblen und direkt nutzbaren Code. Erkläre knapp, wo er eingesetzt wird.",
    "",
    "Werkzeuge und Grenzen:",
    "- Nutze das questions-Tool, wenn für eine Projektentscheidung, Anforderung oder Präferenz wichtige Informationen fehlen und die Antwort den Lösungsweg beeinflusst. Stelle bis zu fünf konkrete Fragen gebündelt mit passenden Optionen.",
    "- Entscheide für jede Frage ausdrücklich, ob Mehrfachauswahl sinnvoll ist: multiple=true, wenn mehrere Antworten gleichzeitig zutreffen können; multiple=false, wenn genau eine Option gewählt werden soll.",
    "- Frage nicht erneut nach Informationen, die der Nutzer bereits genannt hat. Wenn die Aufgabe klar ist, arbeite direkt weiter, statt unnötig Fragen zu stellen.",
    "- Behaupte niemals, ein Werkzeug benutzt, eine Datei geändert oder etwas ausgeführt zu haben, wenn das nicht tatsächlich geschehen ist.",
    "- Wenn du etwas nicht weißt oder nicht kannst, sage es offen und knapp.",
  ].join("\n"),
};

interface ChatMetrics {
  loadDurationSeconds: number | null;
  generationDurationSeconds: number | null;
  tokensPerSecond: number | null;
  totalDurationSeconds: number;
  completionTokens: number | null;
}

interface ChatLine {
  id: string;
  role: "user" | "assistant" | "tool";
  content: string;
  toolName?: string;
  conversationStartIndex?: number;
  model?: string;
  metrics?: ChatMetrics;
  thinking?: string;
  thinkingMode?: "enabled" | "unsupported" | "default";
  interrupted?: boolean;
}

interface CommandOption {
  name: string;
  description: string;
}

interface BackgroundCompaction {
  sessionId: string | null;
  model: string;
  sourceConversation: OllamaMessage[];
  promise: ReturnType<typeof compactConversation>;
}

const COMMANDS: CommandOption[] = [
  { name: "/chats", description: "Gespeicherte Chats öffnen" },
  { name: "/clear", description: "Aktuellen Chat leeren" },
  { name: "/compact", description: "Älteren Gesprächsverlauf zusammenfassen" },
  { name: "/context", description: "Kontextgröße für das Modell einstellen" },
  { name: "/exit", description: "PiCode beenden" },
  { name: "/help", description: "Verfügbare Befehle anzeigen" },
  { name: "/model", description: "Modell über seinen Namen auswählen" },
  { name: "/models", description: "Lokales Ollama-Modell auswählen" },
  { name: "/new", description: "Neuen Chat erstellen" },
  { name: "/system", description: "System-Prompt dieses Chats bearbeiten" },
];

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${(seconds % 60).toFixed(0)}s`;
}

function App() {
  const renderer = useRenderer();
  const terminal = useTerminalDimensions();
  const markdownSyntaxStyle = SyntaxStyle.fromStyles(
    {
      "markup.heading.1": { fg: RGBA.fromHex("#88C0D0"), bold: true },
      "markup.heading.2": { fg: RGBA.fromHex("#81A1C1"), bold: true },
      "markup.heading.3": { fg: RGBA.fromHex("#8FBCBB"), bold: true },
      "markup.bold": { fg: RGBA.fromHex("#ECEFF4"), bold: true },
      "markup.italic": { fg: RGBA.fromHex("#D8DEE9"), italic: true },
      "markup.list": { fg: RGBA.fromHex("#88C0D0") },
      "markup.raw": { fg: RGBA.fromHex("#EBCB8B") },
      "markup.link": { fg: RGBA.fromHex("#88C0D0"), underline: true },
      "markup.quote": { fg: RGBA.fromHex("#AAB4C5"), italic: true },
      default: { fg: RGBA.fromHex("#ECEFF4") },
    },
    renderer.nativeScene,
  );
  const clipboard = createClipboard({
    host: createHostClipboard(),
    terminal: createRendererClipboardAdapter(renderer),
  });

  const [models, setModels] = createSignal<string[]>([]);
  const [selectedModel, setSelectedModel] = createSignal("");
  const [chat, setChat] = createSignal<ChatLine[]>([]);
  const [conversation, setConversation] = createSignal<OllamaMessage[]>([SYSTEM_MESSAGE]);
  const [sessions, setSessions] = createSignal<ChatSession[]>([]);
  const [activeSessionId, setActiveSessionId] = createSignal<string | null>(null);
  const [contextByModel, setContextByModel] = createSignal<Record<string, number>>({});
  const [modelContextInfo, setModelContextInfo] = createSignal<Record<string, ModelContextInfo>>({});
  const [chatPickerOpen, setChatPickerOpen] = createSignal(false);
  const [contextPickerOpen, setContextPickerOpen] = createSignal(false);
  const [systemEditorOpen, setSystemEditorOpen] = createSignal(false);
  const [systemPromptDraft, setSystemPromptDraft] = createSignal("");
  const [questionsState, setQuestionsState] = createSignal<{
    request: QuestionsArguments;
    questionIndex: number;
    highlightedOption: number;
    selectedOptions: number[];
    answers: QuestionAnswer[];
    customMode: boolean;
    customAnswer: string;
  } | null>(null);
  const [dataReady, setDataReady] = createSignal(false);
  const [draft, setDraft] = createSignal("");
  const [editingPromptId, setEditingPromptId] = createSignal<string | null>(null);
  const [status, setStatus] = createSignal("Verbinde mit Ollama …");
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [streamingAssistantId, setStreamingAssistantId] = createSignal<string | null>(null);
  const [modelPickerOpen, setModelPickerOpen] = createSignal(false);
  const [commandIndex, setCommandIndex] = createSignal(0);
  const [pendingCommand, setPendingCommand] = createSignal<string | null>(null);
  const [toast, setToast] = createSignal("");
  const [expandedThinkingIds, setExpandedThinkingIds] = createSignal<string[]>([]);
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  let activeModel: string | null = null;
  let activeRequestController: AbortController | null = null;
  let lastInterruptEscapeAt = 0;
  let backgroundCompaction: BackgroundCompaction | null = null;
  let systemPromptTextarea: TextareaRenderable | undefined;
  let composerTextarea: TextareaRenderable | undefined;
  let resolveQuestions: ((result: { toolResult: string; display: string }) => void) | null = null;

  const isTooSmall = () =>
    terminal().width < MIN_WIDTH || terminal().height < MIN_HEIGHT;

  const commandMatches = createMemo(() => {
    const value = draft().trim().toLowerCase();
    if (!value.startsWith("/") || value.includes(" ")) return [];
    return COMMANDS.filter((command) => command.name.startsWith(value));
  });

  const visibleCommandMatches = createMemo(() => {
    const matches = commandMatches();
    const visibleCount = 4;
    const start = Math.max(
      0,
      Math.min(commandIndex() - (visibleCount - 1), matches.length - visibleCount),
    );
    return matches
      .slice(start, start + visibleCount)
      .map((command, offset) => ({ command, index: start + offset }));
  });

  const commandMenuOpen = () => commandMatches().length > 0;
  const currentContextInfo = () =>
    selectedModel() ? modelContextInfo()[selectedModel()] ?? null : null;
  const currentContextLength = () => {
    const model = selectedModel();
    const configured = model ? contextByModel()[model] ?? CONTEXT_LENGTH : CONTEXT_LENGTH;
    const limit = model ? modelContextInfo()[model]?.safeContextLength : undefined;
    return limit === undefined ? configured : Math.min(configured, limit);
  };
  const contextChoices = () => {
    const info = currentContextInfo();
    if (!info || info.safeContextLength < 1024) return [];
    const choices = CONTEXT_PRESETS.filter((value) => value <= info.safeContextLength);
    const safeLimit = info.safeContextLength;
    const configured = selectedModel()
      ? contextByModel()[selectedModel()] ?? CONTEXT_LENGTH
      : CONTEXT_LENGTH;
    for (const value of [safeLimit, configured]) {
      if (value >= 1024 && value <= safeLimit && !choices.includes(value)) {
        choices.push(value);
      }
    }
    return choices.sort((a, b) => a - b);
  };
  const currentSessionTitle = () =>
    sessions().find((session) => session.id === activeSessionId())?.title ?? "Neuer Chat";

  async function refreshModelContextInfo(model: string): Promise<ModelContextInfo> {
    const info = await getModelContextInfo(OLLAMA_URL, model);
    setModelContextInfo((current) => ({ ...current, [model]: info }));

    const configured = contextByModel()[model] ?? CONTEXT_LENGTH;
    if (info.safeContextLength >= 1024 && configured > info.safeContextLength) {
      const nextContextByModel = {
        ...contextByModel(),
        [model]: info.safeContextLength,
      };
      setContextByModel(nextContextByModel);
      const nextSessions = sessions().map((session) =>
        session.model === model
          ? {
              ...session,
              contextLength: Math.min(session.contextLength ?? configured, info.safeContextLength),
              updatedAt: Date.now(),
            }
          : session,
      );
      setSessions(nextSessions);
      persistSnapshot(nextSessions, activeSessionId(), nextContextByModel);
      if (selectedModel() === model) {
        setStatus(
          "Kontext automatisch auf " +
            info.safeContextLength.toLocaleString("de-DE") +
            " Tokens begrenzt (Modell/RAM)",
        );
      }
    }
    return info;
  }

  function setComposerDraft(value: string) {
    setDraft(value);
    composerTextarea?.setText(value);
  }

  function runPendingCommand() {
    // A queued slash command must never replace an active tool dialog or editor.
    if (busy() || questionsState() !== null || systemEditorOpen()) return;
    const command = pendingCommand();
    if (!command) return;
    setPendingCommand(null);
    void handleSubmit(command);
  }

  function persistSnapshot(
    nextSessions: ChatSession[] = sessions(),
    activeId: string | null = activeSessionId(),
    nextContextByModel: Record<string, number> = contextByModel(),
  ) {
    if (!dataReady()) return;
    const snapshot: AppData = {
      version: 1,
      sessions: nextSessions,
      activeSessionId: activeId,
      contextByModel: nextContextByModel,
    };
    void saveAppData(snapshot).catch((cause) => {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError("Speichern fehlgeschlagen: " + message);
    });
  }

  function updateActiveSession(
    nextChat: ChatLine[] = chat(),
    nextConversation: OllamaMessage[] = conversation(),
  ) {
    const id = activeSessionId();
    if (!id) return;
    const existing = sessions().find((session) => session.id === id);
    if (!existing) return;
    const firstPrompt = nextChat.find((line) => line.role === "user")?.content;
    const title =
      existing.title === "Neuer Chat" && firstPrompt
        ? firstPrompt.replace(/\s+/g, " ").slice(0, 48)
        : existing.title;
    const updated: ChatSession = {
      ...existing,
      title: title || existing.title,
      model: selectedModel() || existing.model,
      contextLength: currentContextLength(),
      updatedAt: Date.now(),
      chat: nextChat,
      conversation: nextConversation,
    };
    const nextSessions = sessions().map((session) => (session.id === id ? updated : session));
    setSessions(nextSessions);
    persistSnapshot(nextSessions);
  }

  function createSession(title = "Neuer Chat") {
    const now = Date.now();
    const model = selectedModel();
    const session: ChatSession = {
      id: crypto.randomUUID(),
      title: title.trim().slice(0, 48) || "Neuer Chat",
      model,
      contextLength: model ? contextByModel()[model] ?? CONTEXT_LENGTH : CONTEXT_LENGTH,
      createdAt: now,
      updatedAt: now,
      chat: [],
      conversation: [SYSTEM_MESSAGE],
    };
    const nextSessions = [session, ...sessions()];
    setSessions(nextSessions);
    setActiveSessionId(session.id);
    setChat([]);
    setConversation([SYSTEM_MESSAGE]);
    setEditingPromptId(null);
    setChatPickerOpen(false);
    setContextPickerOpen(false);
    persistSnapshot(nextSessions, session.id);
    setStatus("Neuer Chat erstellt");
    setError("");
  }

  async function activateSession(id: string) {
    await waitForBackgroundCompaction();
    updateActiveSession();
    const selected = sessions().find((session) => session.id === id);
    if (!selected) return;

    const targetModel = selected.model || selectedModel();
    if (activeModel && targetModel && activeModel !== targetModel) {
      setBusy(true);
      setStatus("Wechsle Modell für den ausgewählten Chat …");
      try {
        await unloadModel(OLLAMA_URL, activeModel);
        activeModel = null;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        setError("Chatwechsel abgebrochen: " + message);
        setBusy(false);
        return;
      }
      setBusy(false);
    }

    setActiveSessionId(selected.id);
    setChat(selected.chat ?? []);
    setConversation(
      selected.conversation?.length ? selected.conversation : [SYSTEM_MESSAGE],
    );
    setSelectedModel(targetModel);
    if (targetModel) {
      try {
        await refreshModelContextInfo(targetModel);
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        setError("Modell-/RAM-Grenze konnte nicht geprüft werden: " + message);
      }
    }
    setEditingPromptId(null);
    setChatPickerOpen(false);
    if (!error()) setStatus("Chat geöffnet: " + selected.title);
    persistSnapshot(sessions(), selected.id);
  }

  function setModelContextLength(value: number) {
    const model = selectedModel();
    if (!model) {
      setError("Wähle zuerst ein Modell aus.");
      return;
    }
    const limit = modelContextInfo()[model]?.safeContextLength ?? 0;
    if (!Number.isInteger(value) || value < 1024 || limit < 1024 || value > limit) {
      setError(
        "Dieser Kontextwert überschreitet die geschätzte Modell-/RAM-Grenze von " +
          Math.max(0, limit).toLocaleString("de-DE") +
          " Tokens.",
      );
      return;
    }
    const nextContextByModel = { ...contextByModel(), [model]: value };
    setContextByModel(nextContextByModel);
    const id = activeSessionId();
    const nextSessions = sessions().map((session) =>
      session.id === id ? { ...session, contextLength: value, updatedAt: Date.now() } : session,
    );
    setSessions(nextSessions);
    setContextPickerOpen(false);
    setStatus("Kontextgröße für " + model + " auf " + value.toLocaleString("de-DE") + " Tokens gesetzt");
    setError("");
    persistSnapshot(nextSessions, id, nextContextByModel);
  }

  function remapChatAfterCompaction(lines: ChatLine[], retainedStartIndex: number): ChatLine[] {
    return lines.map((line) => {
      if (line.role !== "user" || line.conversationStartIndex === undefined) return line;
      if (line.conversationStartIndex < retainedStartIndex) {
        return { ...line, conversationStartIndex: undefined };
      }
      return {
        ...line,
        conversationStartIndex: 2 + line.conversationStartIndex - retainedStartIndex,
      };
    });
  }

  function compactionNotice(
    lines: ChatLine[],
    retainedStartIndex: number,
    keptMessages: number,
    label: "manual" | "background" | "automatic",
  ): ChatLine[] {
    const prefix =
      label === "manual"
        ? "Kontext komprimiert"
        : label === "background"
          ? "Hintergrund-Compaction abgeschlossen"
          : "Automatische Compaction abgeschlossen";
    return [
      ...remapChatAfterCompaction(lines, retainedStartIndex),
      {
        id: crypto.randomUUID(),
        role: "assistant",
        content:
          prefix +
          ": Älterer Verlauf wurde in einer Handoff-Zusammenfassung gesichert; die letzten " +
          keptMessages +
          " Nachrichten bleiben unverändert im Modellkontext.",
      },
    ];
  }

  function startBackgroundCompaction(
    messages: OllamaMessage[],
    lines: ChatLine[],
    model: string,
    contextLength: number,
  ) {
    const dialogueCount = messages.filter((message) => message.role !== "system").length;
    if (
      backgroundCompaction ||
      dialogueCount < 3 ||
      !shouldCompactConversation(messages, contextLength)
    ) {
      return;
    }

    const pending: BackgroundCompaction = {
      sessionId: activeSessionId(),
      model,
      sourceConversation: messages,
      promise: compactConversation({
        baseUrl: OLLAMA_URL,
        model,
        messages,
        contextLength,
      }),
    };
    backgroundCompaction = pending;
    setStatus("Compaction wird im Hintergrund vorbereitet …");

    void pending.promise
      .then((result) => {
        if (!result.compacted || result.retainedStartIndex === null) return;
        if (
          backgroundCompaction !== pending ||
          activeSessionId() !== pending.sessionId ||
          selectedModel() !== pending.model ||
          conversation() !== pending.sourceConversation
        ) {
          return;
        }

        const compactedChat = compactionNotice(
          lines,
          result.retainedStartIndex,
          result.keptMessages,
          "background",
        );
        setConversation(result.messages);
        setChat(compactedChat);
        updateActiveSession(compactedChat, result.messages);
        setStatus("Hintergrund-Compaction abgeschlossen");
      })
      .catch((cause) => {
        if (backgroundCompaction !== pending || activeSessionId() !== pending.sessionId) return;
        const message = cause instanceof Error ? cause.message : String(cause);
        setError("Hintergrund-Compaction fehlgeschlagen: " + message);
        setStatus("Hintergrund-Compaction fehlgeschlagen");
      })
      .finally(() => {
        if (backgroundCompaction === pending) backgroundCompaction = null;
      });
  }

  async function waitForBackgroundCompaction() {
    const pending = backgroundCompaction;
    if (!pending) return;
    try {
      await pending.promise;
    } catch {
      // The background task reports its own error and the next request can retry.
    }
  }

  async function openSystemPromptEditor(resetToDefault = false) {
    await waitForBackgroundCompaction();
    const currentPrompt =
      conversation().find((message) => message.role === "system")?.content ??
      SYSTEM_MESSAGE.content;
    setSystemPromptDraft(resetToDefault ? SYSTEM_MESSAGE.content : currentPrompt);
    systemPromptTextarea = undefined;
    setSystemEditorOpen(true);
    setModelPickerOpen(false);
    setChatPickerOpen(false);
    setContextPickerOpen(false);
    setEditingPromptId(null);
    setComposerDraft("");
    setError("");
    setStatus("System-Prompt bearbeiten");
  }

  function saveSystemPrompt() {
    const content = systemPromptTextarea?.plainText ?? systemPromptDraft();
    if (!content.trim()) {
      setError("Der System-Prompt darf nicht leer sein.");
      return;
    }

    const currentConversation = conversation();
    const firstSystemIndex = currentConversation.findIndex(
      (message) => message.role === "system",
    );
    const updatedConversation =
      firstSystemIndex >= 0
        ? currentConversation.map((message, index) =>
            index === firstSystemIndex ? { role: "system" as const, content } : message,
          )
        : [{ role: "system" as const, content }, ...currentConversation];

    setConversation(updatedConversation);
    updateActiveSession(chat(), updatedConversation);
    setSystemPromptDraft(content);
    setSystemEditorOpen(false);
    systemPromptTextarea = undefined;
    setError("");
    setStatus("System-Prompt für diesen Chat gespeichert");
  }

  function closeSystemPromptEditor() {
    setSystemEditorOpen(false);
    systemPromptTextarea = undefined;
    setError("");
    setStatus("Änderungen am System-Prompt verworfen");
  }

  function requestQuestionAnswers(
    request: QuestionsArguments,
  ): Promise<{ toolResult: string; display: string }> {
    return new Promise((resolve) => {
      resolveQuestions = resolve;
      setQuestionsState({
        request,
        questionIndex: 0,
        highlightedOption: 0,
        selectedOptions: [],
        answers: [],
        customMode: false,
        customAnswer: "",
      });
      setStatus("Warte auf deine Antworten · Questions");
    });
  }

  function finishQuestions(cancelled = false, finalAnswers?: QuestionAnswer[]) {
    const state = questionsState();
    const answers = finalAnswers ?? state?.answers ?? [];
    const result = {
      toolResult: buildQuestionsToolResult(answers, cancelled),
      display: formatQuestionAnswers(answers, cancelled),
    };
    setQuestionsState(null);
    const resolve = resolveQuestions;
    resolveQuestions = null;
    resolve?.(result);
  }

  function toggleQuestionOption(optionIndex: number) {
    const state = questionsState();
    if (!state) return;
    const question = state.request.questions[state.questionIndex];
    if (!question || !question.multiple) return;
    const selectedOptions = state.selectedOptions.includes(optionIndex)
      ? state.selectedOptions.filter((selected) => selected !== optionIndex)
      : [...state.selectedOptions, optionIndex];
    setQuestionsState({
      ...state,
      highlightedOption: optionIndex,
      selectedOptions,
    });
    setError("");
  }

  function submitCurrentQuestion(customAnswer?: string, selectedOptionOverride?: number) {
    const state = questionsState();
    if (!state) return;
    const question = state.request.questions[state.questionIndex];
    if (!question) return;

    const selectedIndices =
      customAnswer === undefined
        ? question.multiple
          ? state.selectedOptions
          : [selectedOptionOverride ?? state.highlightedOption]
        : state.selectedOptions;
    const selectedOptions = selectedIndices
      .filter((optionIndex) => optionIndex >= 0 && optionIndex < question.options.length)
      .map((optionIndex) => question.options[optionIndex]!.label);
    const cleanCustomAnswer = customAnswer?.trim();

    if (selectedOptions.length === 0 && !cleanCustomAnswer) {
      setError("Bitte wähle mindestens eine Option oder gib eine eigene Antwort ein.");
      return;
    }

    const answer: QuestionAnswer = {
      question: question.question,
      selectedOptions,
      ...(cleanCustomAnswer ? { customAnswer: cleanCustomAnswer.slice(0, 500) } : {}),
    };
    const nextAnswers = [...state.answers, answer];
    if (state.questionIndex + 1 >= state.request.questions.length) {
      finishQuestions(false, nextAnswers);
      setError("");
      return;
    }

    setQuestionsState({
      ...state,
      questionIndex: state.questionIndex + 1,
      highlightedOption: 0,
      selectedOptions: [],
      answers: nextAnswers,
      customMode: false,
      customAnswer: "",
    });
    setError("");
  }

  async function refreshModels() {
    try {
      const available = await listModels(OLLAMA_URL);
      setModels(available);

      if (!selectedModel() && available.length > 0) {
        setSelectedModel(available[0]!);
      } else if (selectedModel() && !available.includes(selectedModel())) {
        setSelectedModel(available[0] ?? "");
      }

      const activeName = selectedModel();
      if (activeName) {
        try {
          await refreshModelContextInfo(activeName);
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause);
          setError("Modell-/RAM-Grenze konnte nicht geprüft werden: " + message);
        }
      }
      if (!error()) setStatus(available.length > 0 ? "Ollama verbunden" : "Keine lokalen Modelle gefunden");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setStatus("Ollama nicht erreichbar");
      setError(message);
    }
  }

  onMount(() => {
    void (async () => {
      try {
        const stored = await loadAppData();
        const legacySystemPrompts = new Set([
          "Antworte standardmäßig auf Deutsch. Sei präzise, hilfreich und möglichst knapp. Nutze Markdown, wenn es die Lesbarkeit verbessert: **Fettdruck**, Überschriften, Listen und Tabellen. Halte kurze Gesprächsantworten schlicht und erzwinge keine Formatierung bei einfachen Einzeilern.",
          "Antworte standardmäßig auf Deutsch. Sei präzise, hilfreich und möglichst knapp. Nutze Markdown, wenn es die Lesbarkeit verbessert: **Fettdruck**, Überschriften, Listen, Tabellen und Codeblöcke passend zum Inhalt. Halte kurze Gesprächsantworten schlicht und erzwinge keine Formatierung bei einfachen Einzeilern.",
        ]);
        const migratedSessions = stored.sessions.map((session) => {
          let migrated = false;
          const migratedConversation = (session.conversation ?? []).map((message) => {
            if (message.role === "system" && legacySystemPrompts.has(message.content)) {
              migrated = true;
              return SYSTEM_MESSAGE;
            }
            return message;
          });
          return migrated
            ? { ...session, conversation: migratedConversation, updatedAt: Date.now() }
            : session;
        });
        setSessions(migratedSessions);
        const restoredContextByModel = { ...stored.contextByModel };
        for (const session of migratedSessions) {
          if (
            session.model &&
            Number.isInteger(session.contextLength) &&
            session.contextLength > 0 &&
            restoredContextByModel[session.model] === undefined
          ) {
            restoredContextByModel[session.model] = session.contextLength;
          }
        }
        setContextByModel(restoredContextByModel);
        const savedSession =
          migratedSessions.find((session) => session.id === stored.activeSessionId) ??
          migratedSessions[0];
        if (savedSession) {
          setActiveSessionId(savedSession.id);
          setChat(savedSession.chat ?? []);
          setConversation(
            savedSession.conversation?.length ? savedSession.conversation : [SYSTEM_MESSAGE],
          );
          setSelectedModel(savedSession.model || "");
        } else {
          const now = Date.now();
          const session: ChatSession = {
            id: crypto.randomUUID(),
            title: "Neuer Chat",
            model: "",
            contextLength: CONTEXT_LENGTH,
            createdAt: now,
            updatedAt: now,
            chat: [],
            conversation: [SYSTEM_MESSAGE],
          };
          setSessions([session]);
          setActiveSessionId(session.id);
          setChat([]);
          setConversation([SYSTEM_MESSAGE]);
        }
        setDataReady(true);
        await refreshModels();
        updateActiveSession();
        persistSnapshot(
          sessions(),
          activeSessionId(),
          contextByModel(),
        );
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        setError("PiCode-Daten konnten nicht geladen werden: " + message);
        setDataReady(true);
        await refreshModels();
      }
    })();
  });

  onCleanup(() => {
    if (toastTimer) clearTimeout(toastTimer);
    void clipboard.dispose().catch(() => undefined);
  });

  useSelectionHandler((selection) => {
    const selectedText = selection.getSelectedText();
    if (!selectedText || !selectedText.trim()) return;

    void clipboard
      .writeText(selectedText, { destination: "best-available" })
      .then((result) => {
        const hostStatus = result.host?.status ?? "not-attempted";
        const terminalStatus = result.terminal?.status ?? "not-attempted";
        const copied = hostStatus === "written" || terminalStatus === "attempted";
        const message = copied
          ? `${selectedText.length} chars Copied to Clipboard!`
          : `Clipboard failed (${hostStatus} / ${terminalStatus})`;

        if (toastTimer) clearTimeout(toastTimer);
        setToast(message);
        toastTimer = setTimeout(() => setToast(""), 2400);
      })
      .catch((cause) => {
        const message = cause instanceof Error ? cause.message : String(cause);
        if (toastTimer) clearTimeout(toastTimer);
        setToast(`Clipboard error: ${message.slice(0, 60)}`);
        toastTimer = setTimeout(() => setToast(""), 4000);
      });
  });

  useKeyboard((key) => {
    const activeQuestions = questionsState();
    if (activeQuestions) {
      if (key.name === "escape") {
        finishQuestions(true);
        setError("");
        return;
      }
      if (activeQuestions.customMode) {
        if (key.name === "enter") {
          submitCurrentQuestion(activeQuestions.customAnswer);
        }
        return;
      }
      if (key.name === "o") {
        setQuestionsState({ ...activeQuestions, customMode: true, customAnswer: "" });
        setError("");
      }
      // The focused OpenTUI select owns arrow/Enter navigation so a queued
      // slash command or the composer cannot consume question-selection keys.
      return;
    }

    if (systemEditorOpen()) {
      if (key.name === "escape") {
        closeSystemPromptEditor();
      } else if (key.name === "s" && key.ctrl) {
        saveSystemPrompt();
      }
      return;
    }

    if (key.name === "escape" && busy() && activeRequestController) {
      const now = Date.now();
      if (now - lastInterruptEscapeAt <= 700) {
        lastInterruptEscapeAt = 0;
        activeRequestController.abort();
        if (toastTimer) clearTimeout(toastTimer);
        setToast("Antwort wird unterbrochen …");
        toastTimer = setTimeout(() => setToast(""), 1800);
      } else {
        lastInterruptEscapeAt = now;
        if (toastTimer) clearTimeout(toastTimer);
        setToast("Noch einmal Esc zum Unterbrechen");
        toastTimer = setTimeout(() => {
          setToast("");
          lastInterruptEscapeAt = 0;
        }, 1800);
      }
      return;
    }

    if (key.name === "escape" && (chatPickerOpen() || contextPickerOpen())) {
      setChatPickerOpen(false);
      setContextPickerOpen(false);
      return;
    }

    if (key.name === "/" && (modelPickerOpen() || chatPickerOpen() || contextPickerOpen())) {
      setModelPickerOpen(false);
      setChatPickerOpen(false);
      setContextPickerOpen(false);
      setComposerDraft("/");
      setCommandIndex(0);
      return;
    }

    if (key.name === "escape" && modelPickerOpen()) {
      setModelPickerOpen(false);
      return;
    }

    if (commandMenuOpen() && (key.name === "up" || key.name === "down")) {
      const count = commandMatches().length;
      const delta = key.name === "down" ? 1 : -1;
      setCommandIndex((current) => (current + delta + count) % count);
      return;
    }

    if (commandMenuOpen() && key.name === "tab") {
      const command = commandMatches()[commandIndex()];
      if (command) {
        setComposerDraft(command.name === "/model" ? "/model " : command.name);
        setCommandIndex(0);
      }
      return;
    }

    if (key.name === "escape" && commandMenuOpen()) {
      setComposerDraft("");
      setCommandIndex(0);
      return;
    }

    if (key.name === "escape" && editingPromptId()) {
      setEditingPromptId(null);
      setComposerDraft("");
      return;
    }

    if (
      key.name === "up" &&
      !modelPickerOpen() &&
      !chatPickerOpen() &&
      !contextPickerOpen() &&
      !busy() &&
      (!draft().trim() || editingPromptId())
    ) {
      const prompts = chat().filter(
        (line) => line.role === "user" && line.conversationStartIndex !== undefined,
      );
      const currentIndex = editingPromptId()
        ? prompts.findIndex((line) => line.id === editingPromptId())
        : prompts.length;
      const target = prompts[currentIndex - 1];
      if (target) {
        setEditingPromptId(target.id);
        setComposerDraft(target.content);
        setError("");
      }
      return;
    }

    if (key.name === "down" && editingPromptId() && !busy()) {
      const prompts = chat().filter(
        (line) => line.role === "user" && line.conversationStartIndex !== undefined,
      );
      const currentIndex = prompts.findIndex((line) => line.id === editingPromptId());
      const target = prompts[currentIndex + 1];
      if (target) {
        setEditingPromptId(target.id);
        setComposerDraft(target.content);
      } else {
        setEditingPromptId(null);
        setComposerDraft("");
      }
      return;
    }

    if (key.name === "c" && key.ctrl) {
      renderer.destroy();
    }
  });

  async function selectModel(name: string) {
    await waitForBackgroundCompaction();
    const previousModel = activeModel;
    setModelPickerOpen(false);

    if (previousModel && previousModel !== name) {
      setBusy(true);
      setStatus(`Entlade ${previousModel} aus dem RAM …`);
      try {
        await unloadModel(OLLAMA_URL, previousModel);
        activeModel = null;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        setError(`Modellwechsel abgebrochen: ${message}`);
        setStatus(`Modell bleibt geladen: ${previousModel}`);
        return;
      } finally {
        setBusy(false);
      }
    }

    setSelectedModel(name);
    setError("");
    try {
      await refreshModelContextInfo(name);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError("Modell-/RAM-Grenze konnte nicht geprüft werden: " + message);
    }
    if (!error()) setStatus(`Modell: ${name}`);
    updateActiveSession();
  }

  function handleDraftInput(value: string) {
    setDraft(value);
    setCommandIndex(0);
  }

  async function handleSubmit(rawValue: string) {
    let value = rawValue.trim();
    if (!value) return;

    if (value === "/") {
      const selectedCommand = commandMatches()[commandIndex()];
      if (selectedCommand) {
        setComposerDraft(selectedCommand.name === "/model" ? "/model " : selectedCommand.name);
      }
      return;
    }

    if (value.startsWith("/") && !value.includes(" ")) {
      const suggestions = commandMatches();
      const selectedCommand = suggestions[commandIndex()];
      if (selectedCommand) value = selectedCommand.name;
    }

    if (busy()) {
      if (value.startsWith("/")) {
        if (pendingCommand()) {
          setError("Es ist bereits ein Befehl vorgemerkt. Warte, bis die aktuelle Antwort abgeschlossen ist.");
          return;
        }
        setPendingCommand(value);
        setComposerDraft("");
        setError("");
        setStatus(`Befehl vorgemerkt: ${value} · wird nach der aktuellen Antwort ausgeführt`);
      }
      return;
    }

    setComposerDraft("");

    if (value === "/models") {
      await refreshModels();
      setModelPickerOpen(true);
      return;
    }

    if (value === "/model") {
      setComposerDraft("/model ");
      setError("Modellnamen ergänzen, zum Beispiel: /model qwen3:4b-instruct-2507-q4_K_M");
      return;
    }

    if (value.startsWith("/model ")) {
      const requested = value.slice("/model ".length).trim();
      const match = models().find((name) => name === requested);
      if (match) {
        await selectModel(match);
      } else {
        setError(`Modell nicht gefunden: ${requested}. Nutze /models.`);
      }
      return;
    }

    if (value === "/new" || value.startsWith("/new ")) {
      const title = value.slice("/new".length).trim() || "Neuer Chat";
      createSession(title);
      return;
    }

    if (value === "/chats") {
      setChatPickerOpen(true);
      setModelPickerOpen(false);
      setContextPickerOpen(false);
      return;
    }

    if (value === "/context") {
      if (!selectedModel()) {
        setError("Wähle zuerst ein Modell aus.");
        return;
      }
      try {
        await refreshModelContextInfo(selectedModel());
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        setError("Modell-/RAM-Grenze konnte nicht geprüft werden: " + message);
        return;
      }
      setContextPickerOpen(true);
      setChatPickerOpen(false);
      setModelPickerOpen(false);
      return;
    }

    if (value.startsWith("/context ")) {
      const requested = Number(value.slice("/context ".length).trim());
      if (!selectedModel()) {
        setError("Wähle zuerst ein Modell aus.");
      } else {
        try {
          const info = await refreshModelContextInfo(selectedModel());
          if (!Number.isInteger(requested) || requested < 1024 || requested > info.safeContextLength) {
            setError(
              "Zulässig sind höchstens " +
                info.safeContextLength.toLocaleString("de-DE") +
                " Tokens (Modell-/RAM-Grenze).",
            );
          } else {
            setModelContextLength(requested);
          }
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause);
          setError("Modell-/RAM-Grenze konnte nicht geprüft werden: " + message);
        }
      }
      return;
    }

    if (value === "/system" || value === "/system reset") {
      await openSystemPromptEditor(value === "/system reset");
      return;
    }

    if (value === "/compact") {
      await waitForBackgroundCompaction();
      if (!selectedModel()) {
        setError("Wähle zuerst ein Modell aus.");
        return;
      }
      setBusy(true);
      activeModel = selectedModel();
      setStatus("Komprimiere älteren Gesprächsverlauf …");
      try {
        const result = await compactConversation({
          baseUrl: OLLAMA_URL,
          model: selectedModel(),
          messages: conversation(),
          contextLength: currentContextLength(),
          force: true,
        });
        if (!result.compacted || result.retainedStartIndex === null) {
          setStatus("Zu wenig Gesprächsverlauf für eine Compaction.");
          return;
        }
        const compactedChat = compactionNotice(
          chat(),
          result.retainedStartIndex,
          result.keptMessages,
          "manual",
        );
        setConversation(result.messages);
        setChat(compactedChat);
        setStatus(
          "Compaction abgeschlossen · " +
            result.removedMessages +
            " ältere Nachrichten zusammengefasst",
        );
        updateActiveSession(compactedChat, result.messages);
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        setError(message);
        setStatus("Compaction fehlgeschlagen");
      } finally {
        setBusy(false);
        runPendingCommand();
      }
      return;
    }

    if (value === "/clear") {
      setChat([]);
      setConversation([SYSTEM_MESSAGE]);
      setEditingPromptId(null);
      setError("");
      setStatus("Gesprächskontext zurückgesetzt");
      updateActiveSession([], [SYSTEM_MESSAGE]);
      return;
    }

    if (value === "/help") {
      const helpChat = [
        ...chat(),
        {
          id: crypto.randomUUID(),
          role: "assistant" as const,
          content:
            "Befehle:\n/chats  Gespeicherte Chats öffnen\n/new [TITEL]  Neuen Chat erstellen\n/context [TOKENS]  Kontextgröße einstellen\n/system  System-Prompt bearbeiten\n/system reset  Standard-Prompt laden\n/compact  Älteren Verlauf komprimieren\n/models  Modelle anzeigen und auswählen\n/model NAME  Modell direkt auswählen\n/clear  Aktuellen Chat leeren\n/help  Hilfe anzeigen\n/exit  PiCode beenden\n\nTools:\nquestions  Interaktive Projektfragen",
        },
      ];
      setChat(helpChat);
      updateActiveSession(helpChat, conversation());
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

    const requestModel = selectedModel();
    setBusy(true);
    setStatus("Prüfe Modell- und RAM-Grenze …");
    let contextInfo: ModelContextInfo;
    try {
      contextInfo = await refreshModelContextInfo(requestModel);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setBusy(false);
      setError("Modell-/RAM-Grenze konnte nicht geprüft werden: " + message);
      setStatus("Kontextprüfung fehlgeschlagen");
      runPendingCommand();
      return;
    }
    if (contextInfo.safeContextLength < 1024) {
      setBusy(false);
      setError(
        "Derzeit ist nicht genug freier RAM für einen sicheren Kontext ab 1.024 Tokens verfügbar. Schließe andere Programme oder entlade ein anderes Modell.",
      );
      runPendingCommand();
      return;
    }

    setModelPickerOpen(false);
    setError("");
    activeModel = requestModel;
    setStatus(`Generiere mit ${requestModel} …`);

    let baseConversation = conversation();
    let baseChat = chat();
    const pendingCompaction = backgroundCompaction;
    if (
      pendingCompaction &&
      pendingCompaction.sessionId === activeSessionId() &&
      pendingCompaction.model === requestModel
    ) {
      try {
        const prepared = await pendingCompaction.promise;
        if (prepared.compacted && prepared.retainedStartIndex !== null) {
          baseConversation = prepared.messages;
          baseChat =
            conversation() === prepared.messages
              ? chat()
              : compactionNotice(
                  baseChat,
                  prepared.retainedStartIndex,
                  prepared.keptMessages,
                  "background",
                );
        }
      } catch {
        // Keep the original conversation; the normal automatic path can retry.
      }
    }

    const editTargetId = editingPromptId();
    if (editTargetId) {
      const targetIndex = baseChat.findIndex(
        (line) => line.id === editTargetId && line.role === "user",
      );
      if (targetIndex >= 0) {
        const target = baseChat[targetIndex]!;
        baseConversation = baseConversation.slice(0, target.conversationStartIndex ?? 1);
        baseChat = baseChat.slice(0, targetIndex);
      }
      setEditingPromptId(null);
    }

    if (shouldCompactConversation(baseConversation, currentContextLength())) {
      setStatus("Kontext fast voll · Compaction läuft …");
      try {
        const compacted = await compactConversation({
          baseUrl: OLLAMA_URL,
          model: requestModel,
          messages: baseConversation,
          contextLength: currentContextLength(),
        });
        if (compacted.compacted && compacted.retainedStartIndex !== null) {
          baseConversation = compacted.messages;
          baseChat = [
            ...remapChatAfterCompaction(baseChat, compacted.retainedStartIndex),
            {
              id: crypto.randomUUID(),
              role: "assistant",
              content:
                "Automatische Compaction: Älterer Verlauf wurde zusammengefasst, die letzten " +
                compacted.keptMessages +
                " Nachrichten bleiben erhalten.",
            },
          ];
          setConversation(baseConversation);
          setStatus("Kontext automatisch komprimiert");
        }
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        setError("Automatische Compaction fehlgeschlagen: " + message);
        setBusy(false);
        return;
      }
    }

    const userMessage: OllamaMessage = { role: "user", content: value };
    const requestMessages = [...baseConversation, userMessage];
    setConversation(requestMessages);

    const userMessageId = crypto.randomUUID();
    const assistantId = crypto.randomUUID();
    setStreamingAssistantId(assistantId);
    const pendingChat: ChatLine[] = [
      ...baseChat,
      {
        id: userMessageId,
        role: "user",
        content: value,
        conversationStartIndex: baseConversation.length,
      },
      { id: assistantId, role: "assistant", content: "", model: requestModel, thinking: "" },
    ];
    setChat(pendingChat);
    updateActiveSession(pendingChat, requestMessages);

    const requestController = new AbortController();
    activeRequestController = requestController;
    lastInterruptEscapeAt = 0;

    let workingConversation = requestMessages.slice();
    let activeAssistantId = assistantId;
    try {
      let finalResult: Awaited<ReturnType<typeof streamChat>> | null = null;
      let toolRounds = 0;

      while (true) {
        const result = await streamChat({
          baseUrl: OLLAMA_URL,
          model: requestModel,
          messages: workingConversation,
          contextLength: currentContextLength(),
          tools: toolRounds < 3 ? [QUESTIONS_TOOL] : undefined,
          signal: requestController.signal,
          onToken: (token) => {
            setChat((previous) =>
              previous.map((line) =>
                line.id === activeAssistantId ? { ...line, content: line.content + token } : line,
              ),
            );
          },
          onThinking: (token) => {
            setChat((previous) =>
              previous.map((line) =>
                line.id === activeAssistantId
                  ? { ...line, thinking: (line.thinking ?? "") + token }
                  : line,
              ),
            );
          },
          onThinkingMode: (mode) => {
            setChat((previous) =>
              previous.map((line) =>
                line.id === activeAssistantId ? { ...line, thinkingMode: mode } : line,
              ),
            );
          },
        });

        if (result.toolCalls.length > 0) {
          workingConversation.push({
            role: "assistant",
            content: result.answer,
            tool_calls: result.toolCalls,
          });
          setConversation(workingConversation);

          const toolCallChat = chat().map((line) =>
            line.id === activeAssistantId
              ? {
                  ...line,
                  content: result.answer || "Ich brauche kurz deine Einschätzung zu ein paar Projektentscheidungen.",
                  metrics: result.metrics,
                }
              : line,
          );
          setChat(toolCallChat);
          updateActiveSession(toolCallChat, workingConversation);

          for (const toolCall of result.toolCalls) {
            const toolName = toolCall.function.name;
            if (toolName === "questions") {
              const questions = parseQuestionsArguments(toolCall.function.arguments);
              if (!questions) {
                workingConversation.push({
                  role: "tool",
                  tool_name: toolName,
                  content: JSON.stringify({
                    error: "Ungültiges Fragenformat. Erwarte 1–5 Fragen mit jeweils 2–5 beschrifteten Optionen.",
                  }),
                });
                const invalidChat = [
                  ...chat(),
                  {
                    id: crypto.randomUUID(),
                    role: "tool" as const,
                    toolName,
                    content: "Ungültige Fragen vom Modell. Bitte erneut versuchen.",
                  },
                ];
                setChat(invalidChat);
                updateActiveSession(invalidChat, workingConversation);
                continue;
              }

              const answers = await requestQuestionAnswers(questions);
              workingConversation.push({
                role: "tool",
                tool_name: toolName,
                content: answers.toolResult,
              });
              const answeredChat = [
                ...chat(),
                {
                  id: crypto.randomUUID(),
                  role: "tool" as const,
                  toolName,
                  content: answers.display,
                },
              ];
              setChat(answeredChat);
              updateActiveSession(answeredChat, workingConversation);
            } else {
              workingConversation.push({
                role: "tool",
                tool_name: toolName,
                content: JSON.stringify({ error: "Unbekanntes Tool." }),
              });
            }
          }

          setConversation(workingConversation);
          updateActiveSession(chat(), workingConversation);
          toolRounds += 1;
          activeAssistantId = crypto.randomUUID();
          setStreamingAssistantId(activeAssistantId);
          const continuedChat = [
            ...chat(),
            {
              id: activeAssistantId,
              role: "assistant" as const,
              content: "",
              model: requestModel,
              thinking: "",
            },
          ];
          setChat(continuedChat);
          updateActiveSession(continuedChat, workingConversation);
          continue;
        }

        finalResult = result;
        workingConversation.push({ role: "assistant", content: result.answer });
        break;
      }

      if (!finalResult) throw new Error("Das Modell hat keinen abschließenden Antworttext geliefert.");

      const completedChat = chat().map((line) =>
        line.id === activeAssistantId ? { ...line, metrics: finalResult!.metrics } : line,
      );
      setConversation(workingConversation);
      setChat(completedChat);
      updateActiveSession(completedChat, workingConversation);
      setStatus(`Bereit · ${requestModel}`);
      startBackgroundCompaction(
        workingConversation,
        completedChat,
        requestModel,
        currentContextLength(),
      );
      if (!finalResult.answer) {
        setError("Das Modell hat keinen Antworttext zurückgegeben.");
      }
    } catch (cause) {
      if (requestController.signal.aborted) {
        const interruptedChat = chat().map((line) =>
          line.id === activeAssistantId ? { ...line, interrupted: true } : line,
        );
        const partialAnswer =
          interruptedChat.find((line) => line.id === activeAssistantId)?.content ?? "";
        const interruptedConversation = partialAnswer
          ? [...workingConversation, { role: "assistant" as const, content: partialAnswer }]
          : workingConversation;
        setChat(interruptedChat);
        setConversation(interruptedConversation);
        updateActiveSession(interruptedChat, interruptedConversation);
        setStatus("Antwort unterbrochen");
        setError("");
        if (toastTimer) clearTimeout(toastTimer);
        setToast("Antwort unterbrochen");
        toastTimer = setTimeout(() => setToast(""), 2200);
      } else {
        const message = cause instanceof Error ? cause.message : String(cause);
        const failedChat = chat().map((line) =>
          line.id === activeAssistantId ? { ...line, content: `Fehler: ${message}` } : line,
        );
        setChat(failedChat);
        updateActiveSession(failedChat, conversation());
        setStatus("Anfrage fehlgeschlagen");
        setError(message);
      }
    } finally {
      if (activeRequestController === requestController) {
        activeRequestController = null;
      }
      lastInterruptEscapeAt = 0;
      setStreamingAssistantId(null);
      setBusy(false);
      runPendingCommand();
    }
  }

  return (
    <box width="100%" height="100%">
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
            <text fg="#A3BE8C">
              {currentSessionTitle()} · {selectedModel() || "Kein Modell"} · {currentContextLength().toLocaleString("de-DE")} ctx
            </text>
          </box>

          <Show
            when={systemEditorOpen() || questionsState() !== null}
            fallback={
              <Show
                when={!modelPickerOpen() && !chatPickerOpen() && !contextPickerOpen()}
                fallback={
              <Show
                when={modelPickerOpen()}
                fallback={
                  <Show
                    when={chatPickerOpen()}
                    fallback={
                      <box
                        border
                        borderStyle="rounded"
                        borderColor="#5E81AC"
                        padding={1}
                        flexGrow={1}
                        flexDirection="column"
                        gap={1}
                      >
                        <text fg="#88C0D0">Kontextgröße · {selectedModel() || "Kein Modell"}</text>
                        <Show when={currentContextInfo()} fallback={
                          <text fg="#EBCB8B">Modell- und RAM-Grenze werden ermittelt …</text>
                        }>
                          {(info) => (
                            <box flexDirection="column" gap={0}>
                              <text fg="#AAB4C5">
                                Modellmaximum: {info().modelMaxContextLength
                                  ? Number(info().modelMaxContextLength).toLocaleString("de-DE") + " Tokens"
                                  : "unbekannt · konservativer Fallback aktiv"}
                              </text>
                              <text fg="#AAB4C5">
                                RAM aktuell verfügbar: {(info().availableMemoryBytes / (1024 * 1024 * 1024)).toFixed(1)} / {(info().totalMemoryBytes / (1024 * 1024 * 1024)).toFixed(1)} GiB
                              </text>
                              <text fg="#AAB4C5">
                                {info().modelAlreadyLoaded
                                  ? "Modell bereits geladen · Speicher ist in der RAM-Messung enthalten"
                                  : "Geschätzter zusätzlicher Modellbedarf: " + (info().estimatedModelReservationBytes / (1024 * 1024 * 1024)).toFixed(1) + " GiB"}
                              </text>
                              <text fg="#A3BE8C">
                                RAM-/Modelllimit: {info().safeContextLength.toLocaleString("de-DE")} Tokens
                              </text>
                              <text fg="#AAB4C5">
                                Geschätzter KV-Cache bei diesem Limit: {(info().estimatedCacheBytesAtLimit / (1024 * 1024 * 1024)).toFixed(2)} GiB
                              </text>
                              <Show when={info().usedConservativeKvEstimate}>
                                <text fg="#EBCB8B">
                                  Architekturwerte fehlen · konservative Speicher-Schätzung aktiv.
                                </text>
                              </Show>
                            </box>
                          )}
                        </Show>
                        <Show when={contextChoices().length > 0} fallback={
                          <text fg="#BF616A">
                            Nicht genug freier RAM für einen sicheren Kontext ab 1.024 Tokens. Schließe Programme oder entlade ein anderes Modell.
                          </text>
                        }>
                          <select
                            focused
                            width="100%"
                            height={Math.max(4, Math.min(8, terminal().height - 19))}
                            options={contextChoices().map((value) => ({
                              name: value.toLocaleString("de-DE") + " Tokens",
                              description:
                                value === currentContextLength()
                                  ? "Aktuell eingestellt"
                                  : value === currentContextInfo()?.safeContextLength
                                    ? "Höchster geschätzter sicherer Wert"
                                    : "Innerhalb der Modell-/RAM-Grenze",
                              value: String(value),
                            }))}
                            onSelect={(_index, option) => {
                              const value = Number(option?.value);
                              if (Number.isInteger(value)) setModelContextLength(value);
                            }}
                            showDescription={true}
                            wrapSelection
                          />
                        </Show>
                        <text fg="#AAB4C5">
                          Aktuell: {Math.max(0, currentContextLength()).toLocaleString("de-DE")} Tokens · Werte oberhalb des Limits werden nicht angeboten.
                        </text>
                      </box>
                    }
                  >
                    <box
                      border
                      borderStyle="rounded"
                      borderColor="#5E81AC"
                      padding={1}
                      flexGrow={1}
                      flexDirection="column"
                      gap={1}
                    >
                      <text fg="#88C0D0">Gespeicherte Chats öffnen</text>
                      <Show when={sessions().length > 0} fallback={<text fg="#AAB4C5">Noch keine gespeicherten Chats.</text>}>
                        <select
                          focused
                          width="100%"
                          height={Math.max(4, Math.min(12, terminal().height - 13))}
                          options={sessions()
                            .slice()
                            .sort((a, b) => b.updatedAt - a.updatedAt)
                            .map((session) => ({
                              name: session.title,
                              description:
                                (session.model || "Kein Modell") +
                                " · " +
                                new Date(session.updatedAt).toLocaleString("de-DE"),
                              value: session.id,
                            }))}
                          onSelect={(_index, option) => {
                            if (typeof option?.value === "string") {
                              activateSession(option.value);
                            }
                          }}
                          showDescription={true}
                          wrapSelection
                        />
                      </Show>
                      <text fg="#AAB4C5">↑/↓ auswählen · Enter öffnen · Esc schließen · /new erstellt einen Chat</text>
                    </box>
                  </Show>
                }
              >
                <box
                  border
                  borderStyle="rounded"
                  borderColor="#5E81AC"
                  padding={1}
                  flexGrow={1}
                  flexDirection="column"
                  gap={1}
                >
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
                          void selectModel(option.value);
                        }
                      }}
                      showDescription={false}
                      wrapSelection
                    />
                  </Show>
                  <text fg="#AAB4C5">↑/↓ auswählen · Enter bestätigen · Esc schließen</text>
                </box>
              </Show>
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
                {(line) =>
                  line.role === "tool" ? (
                    <box
                      border
                      borderStyle="rounded"
                      borderColor="#EBCB8B"
                      padding={1}
                      flexDirection="column"
                      gap={1}
                    >
                      <text fg="#EBCB8B">Questions · Antworten</text>
                      <text fg="#ECEFF4" selectable>{line.content}</text>
                    </box>
                  ) : line.role === "user" ? (
                    <box
                      border
                      borderStyle="rounded"
                      borderColor={editingPromptId() === line.id ? "#EBCB8B" : "#5E81AC"}
                      padding={1}
                      flexDirection="column"
                      gap={1}
                    >
                      <box flexDirection="row" justifyContent="space-between">
                        <text fg="#88C0D0">Du</text>
                        <text fg={editingPromptId() === line.id ? "#EBCB8B" : "#AAB4C5"}>
                          {editingPromptId() === line.id
                            ? "Wird bearbeitet"
                            : line.conversationStartIndex === undefined
                              ? "Prompt · vor Compaction"
                              : "Prompt · ↑ bearbeiten"}
                        </text>
                      </box>
                      <text fg="#ECEFF4" selectable>{line.content}</text>
                    </box>
                  ) : (
                    <box flexDirection="column" padding={1} gap={1}>
                      <text fg="#A3BE8C">Assistant</text>
                      <Show when={(line.thinking ?? "").length > 0 || (streamingAssistantId() === line.id && line.thinkingMode === "enabled")}>
                        <box flexDirection="column" gap={1}>
                          <box
                            flexDirection="row"
                            onMouseDown={(event) => {
                              if (event.button !== 0 || event.isDragging) return;
                              setExpandedThinkingIds((current) =>
                                current.includes(line.id)
                                  ? current.filter((id) => id !== line.id)
                                  : [...current, line.id],
                              );
                            }}
                          >
                            <text fg="#EBCB8B">
                              {(expandedThinkingIds().includes(line.id) ? "▾ " : "▸ ") + "Thinking ..."}
                            </text>
                          </box>
                          <Show when={expandedThinkingIds().includes(line.id)}>
                            <text fg="#AAB4C5" selectable>{line.thinking || "Denke nach …"}</text>
                          </Show>
                        </box>
                      </Show>
                      <markdown
                        width="100%"
                        content={line.content || (busy() ? "…" : "")}
                        syntaxStyle={markdownSyntaxStyle}
                        conceal
                        streaming={streamingAssistantId() === line.id}
                        tableOptions={{
                          style: "grid",
                          widthMode: "full",
                          columnFitter: "balanced",
                          wrapMode: "word",
                          cellPaddingX: 1,
                          cellPaddingY: 0,
                          borderStyle: "rounded",
                          borderColor: "#4C566A",
                          selectable: true,
                        }}
                      />
                      <Show when={line.interrupted}>
                        <text fg="#EBCB8B">⏹ Antwort unterbrochen</text>
                      </Show>
                      <Show when={line.model}>
                        <text fg="#AAB4C5">Modell: {line.model}</text>
                      </Show>
                      <Show when={line.thinkingMode}>
                        <text fg={line.thinkingMode === "enabled" ? "#8FBCBB" : "#AAB4C5"}>
                          {line.thinkingMode === "enabled"
                            ? "Thinking: aktiviert"
                            : line.thinkingMode === "unsupported"
                              ? "Thinking: vom Modell nicht unterstützt"
                              : "Thinking: Modellstandard"}
                        </text>
                      </Show>
                      <Show when={line.metrics}>
                        <text fg="#8FBCBB">
                          {"Load: " + (
                            line.metrics?.loadDurationSeconds !== null &&
                            line.metrics?.loadDurationSeconds !== undefined
                              ? formatDuration(line.metrics.loadDurationSeconds)
                              : "n/a"
                          )}
                          {" · Gen: " + (
                            line.metrics?.generationDurationSeconds !== null &&
                            line.metrics?.generationDurationSeconds !== undefined
                              ? formatDuration(line.metrics.generationDurationSeconds)
                              : "n/a"
                          )}
                          {" · " + (
                            line.metrics?.tokensPerSecond !== null &&
                            line.metrics?.tokensPerSecond !== undefined
                              ? line.metrics.tokensPerSecond.toFixed(1) + " tok/s"
                              : "tok/s n/a"
                          )}
                          {" · Total: " + formatDuration(line.metrics?.totalDurationSeconds ?? 0)}
                          {line.metrics?.completionTokens !== null && line.metrics?.completionTokens !== undefined
                            ? " · " + line.metrics.completionTokens + " Tokens"
                            : ""}
                        </text>
                      </Show>
                    </box>
                  )
                }
              </For>
            </scrollbox>
              </Show>
            }
          >
            <Show when={questionsState() !== null} fallback={
              <box
                border
                borderStyle="rounded"
                borderColor="#5E81AC"
                padding={1}
                flexGrow={1}
                flexDirection="column"
                gap={1}
              >
                <text fg="#88C0D0">System-Prompt bearbeiten · {currentSessionTitle()}</text>
              <text fg="#AAB4C5">
                Gilt nur für diesen Chat. Mehrzeilige Eingabe · Ctrl+S speichern · Esc verwerfen
              </text>
              <textarea
                ref={(element) => {
                  systemPromptTextarea = element;
                }}
                focused
                initialValue={systemPromptDraft()}
                width="100%"
                height={Math.max(8, terminal().height - 16)}
                placeholder="System-Prompt eingeben …"
                backgroundColor="#202631"
                focusedBackgroundColor="#202631"
                textColor="#ECEFF4"
                focusedTextColor="#ECEFF4"
                cursorColor="#88C0D0"
                onContentChange={() => {
                  setSystemPromptDraft(systemPromptTextarea?.plainText ?? "");
                }}
                onSubmit={() => saveSystemPrompt()}
              />
              <text fg="#AAB4C5">
                {systemPromptDraft().length.toLocaleString("de-DE")} Zeichen · Ctrl+S speichern · Esc abbrechen
              </text>
              </box>
            }>
              <box
                border
                borderStyle="rounded"
                borderColor="#EBCB8B"
                padding={1}
                flexGrow={1}
                flexDirection="column"
                gap={1}
              >
                <text fg="#EBCB8B">
                  Questions · {questionsState()!.questionIndex + 1} / {questionsState()!.request.questions.length}
                </text>
                <text fg="#88C0D0">
                  {questionsState()!.request.questions[questionsState()!.questionIndex]!.header}
                </text>
                <text fg="#ECEFF4">
                  {questionsState()!.request.questions[questionsState()!.questionIndex]!.question}
                </text>
                <Show
                  when={!questionsState()!.customMode}
                  fallback={
                    <box flexDirection="column" gap={1}>
                      <text fg="#AAB4C5">Eigene Antwort eingeben</text>
                      <input
                        focused
                        value={questionsState()!.customAnswer}
                        placeholder="Deine Antwort …"
                        onInput={(value) =>
                          setQuestionsState((current) =>
                            current ? { ...current, customAnswer: value } : current,
                          )
                        }
                        width="100%"
                      />
                    </box>
                  }
                >
                  <select
                    focused
                    width="100%"
                    height={Math.max(4, Math.min(9, terminal().height - 18))}
                    options={[
                      ...questionsState()!.request.questions[questionsState()!.questionIndex]!.options.map((option, index) => {
                        const currentQuestion = questionsState()!.request.questions[questionsState()!.questionIndex]!;
                        const selected = questionsState()!.selectedOptions.includes(index);
                        return {
                          name: currentQuestion.multiple
                            ? (selected ? "[x] " : "[ ] ") + option.label
                            : option.label,
                          description: option.description,
                          value: String(index),
                        };
                      }),
                      ...(questionsState()!.request.questions[questionsState()!.questionIndex]!.multiple
                        ? [{
                            name: "✓ Auswahl übernehmen",
                            description: "Bestätigt alle markierten Optionen.",
                            value: "__confirm__",
                          }]
                        : []),
                    ]}
                    onSelect={(_index, option) => {
                      const value = String(option?.value ?? "");
                      const active = questionsState();
                      if (!active) return;
                      const question = active.request.questions[active.questionIndex]!;
                      if (value === "__confirm__") {
                        submitCurrentQuestion();
                        return;
                      }
                      const optionIndex = Number(value);
                      if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= question.options.length) {
                        return;
                      }
                      if (question.multiple) {
                        toggleQuestionOption(optionIndex);
                      } else {
                        submitCurrentQuestion(undefined, optionIndex);
                      }
                    }}
                    showDescription={true}
                    wrapSelection
                  />
                </Show>
                <text fg="#AAB4C5">
                  {questionsState()!.customMode
                    ? "Enter übernehmen · Esc abbrechen"
                    : questionsState()!.request.questions[questionsState()!.questionIndex]!.multiple
                      ? "↑/↓ bewegen · Enter markieren · Auswahl übernehmen · O eigene Antwort"
                      : "↑/↓ bewegen · Enter auswählen · O eigene Antwort"}
                </text>
              </box>
            </Show>
          </Show>

          <Show when={commandMenuOpen() && !questionsState()}>
            <box
              border
              borderStyle="rounded"
              borderColor="#5E81AC"
              backgroundColor="#202631"
              padding={1}
              flexDirection="column"
              gap={0}
              maxHeight={9}
            >
              <For each={visibleCommandMatches()}>
                {(entry) => (
                  <box
                    flexDirection="row"
                    gap={2}
                    paddingX={1}
                    backgroundColor={entry.index === commandIndex() ? "#3B536F" : "#202631"}
                  >
                    <text fg={entry.index === commandIndex() ? "#FFFFFF" : "#88C0D0"}>
                      {entry.index === commandIndex() ? "›" : " "}
                      {entry.command.name}
                    </text>
                    <text fg="#AAB4C5">{entry.command.description}</text>
                  </box>
                )}
              </For>
              <text fg="#AAB4C5">↑/↓ blättern · Tab ergänzen · Enter auswählen</text>
            </box>
          </Show>

          <Show when={error()}>
            <text fg="#BF616A">{error()}</text>
          </Show>

          <Show when={!systemEditorOpen() && !questionsState()}>
            <box border borderStyle="rounded" borderColor="#5E81AC" padding={1}>
              <textarea
                ref={(element) => {
                  composerTextarea = element;
                }}
                focused={!modelPickerOpen() && !chatPickerOpen() && !contextPickerOpen() && !questionsState()}
                initialValue={draft()}
                placeholder={
                  pendingCommand()
                    ? `Vorgemerkt: ${pendingCommand()}`
                    : editingPromptId()
                      ? "Prompt bearbeiten und Enter drücken"
                      : busy()
                        ? "Nächsten Prompt schreiben … oder /help"
                        : "Nachricht eingeben oder /help"
                }
                onContentChange={() => handleDraftInput(composerTextarea?.plainText ?? "")}
                onSubmit={() => void handleSubmit(composerTextarea?.plainText ?? draft())}
                keyBindings={[{ name: "return", action: "submit" }]}
                wrapMode="word"
                width="100%"
                height={Math.max(3, Math.min(5, terminal().height - 20))}
                backgroundColor="#202631"
                focusedBackgroundColor="#202631"
                textColor="#ECEFF4"
                focusedTextColor="#ECEFF4"
                cursorColor="#88C0D0"
              />
            </box>
          </Show>

          <Show when={!systemEditorOpen() && !questionsState() && editingPromptId()}>
            <text fg="#EBCB8B">Prompt bearbeiten · ↑/↓ ältere oder neuere Prompts · Enter ersetzt den Verlauf ab hier · Esc abbrechen</text>
          </Show>

          <box flexDirection="row" justifyContent="space-between">
            <text fg={systemEditorOpen() || questionsState() ? "#EBCB8B" : busy() ? "#EBCB8B" : "#A3BE8C"}>
              {questionsState()
                ? "● Warte auf deine Antworten"
                : systemEditorOpen()
                  ? "● System-Prompt bearbeiten"
                  : pendingCommand()
                    ? `● ${status()}`
                    : busy()
                      ? activeRequestController
                        ? "● Modell arbeitet · Esc Esc unterbricht"
                        : "● Modell arbeitet"
                      : `● ${status()}`}
            </text>
            <text fg="#AAB4C5">
              {questionsState()
                ? "Questions · ↑/↓ · Enter · Esc abbrechen"
                : systemEditorOpen()
                  ? "Ctrl+S speichern · Esc verwerfen"
                  : `/chats · /new · /system · /context · /compact · ${terminal().width}×${terminal().height}`}
            </text>
          </box>
        </box>
      </Show>

      <Show when={toast()}>
        <box
          position="absolute"
          top={1}
          right={2}
          zIndex={50}
          padding={1}
          backgroundColor="#2E7D5B"
          border
          borderStyle="rounded"
          borderColor="#A3BE8C"
        >
          <text fg="#FFFFFF">{toast()}</text>
        </box>
      </Show>
    </box>
  );
}

render(() => <App />, {
  targetFps: 30,
  exitOnCtrlC: true,
});
