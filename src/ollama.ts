import { readFile } from "node:fs/promises";
import { freemem, totalmem } from "node:os";

export interface OllamaToolCall {
  function: {
    name: string;
    arguments: Record<string, unknown>;
  };
}

export interface OllamaToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface OllamaMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_name?: string;
  tool_calls?: OllamaToolCall[];
}

interface OllamaTag {
  name?: string;
  model?: string;
  size?: number;
}

interface TagsResponse {
  models?: OllamaTag[];
}

interface RunningOllamaModel {
  name?: string;
  model?: string;
  size?: number;
  size_vram?: number;
}

interface RunningModelsResponse {
  models?: RunningOllamaModel[];
}

type ThinkValue = boolean | string;
type ThinkingMode = "enabled" | "unsupported" | "default";

interface ShowResponse {
  thinking?: {
    values?: ThinkValue[];
    default?: ThinkValue;
  };
  model_info?: Record<string, unknown>;
  details?: {
    parameter_size?: string;
    quantization_level?: string;
  };
}

export interface ModelContextInfo {
  modelMaxContextLength: number | null;
  safeContextLength: number;
  availableMemoryBytes: number;
  totalMemoryBytes: number;
  estimatedKvBytesPerToken: number;
  estimatedModelReservationBytes: number;
  estimatedCacheBytesAtLimit: number;
  modelAlreadyLoaded: boolean;
  usedConservativeKvEstimate: boolean;
}

const GIB = 1024 * 1024 * 1024;
const KV_CACHE_SAFETY_FACTOR = 1.25;
const UNKNOWN_MODEL_CONTEXT_LIMIT = 4096;
const UNKNOWN_KV_BYTES_PER_TOKEN = 256 * 1024;

async function getSystemMemory(): Promise<{ availableBytes: number; totalBytes: number }> {
  const totalBytes = totalmem();
  try {
    const meminfo = await readFile("/proc/meminfo", "utf8");
    const availableMatch = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB$/m);
    if (availableMatch) {
      return {
        availableBytes: Number(availableMatch[1]) * 1024,
        totalBytes,
      };
    }
  } catch {
    // Non-Linux fallback: use the free-memory value exposed by the OS.
  }
  return { availableBytes: freemem(), totalBytes };
}

function numericModelInfo(info: Record<string, unknown>, key: string): number | null {
  const value = info[key];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function readModelContextLength(info: Record<string, unknown>, architecture: string): number | null {
  const direct = architecture ? numericModelInfo(info, architecture + ".context_length") : null;
  if (direct) return Math.floor(direct);
  const anyContext = Object.entries(info).find(
    ([key, value]) => key.endsWith(".context_length") && typeof value === "number" && value > 0,
  );
  return anyContext ? Math.floor(anyContext[1] as number) : null;
}

function estimateKvBytesPerToken(info: Record<string, unknown>, architecture: string): number | null {
  const prefix = architecture + ".";
  const layers = numericModelInfo(info, prefix + "block_count");
  const kvHeads = numericModelInfo(info, prefix + "attention.head_count_kv");
  const heads = numericModelInfo(info, prefix + "attention.head_count");
  const embeddingLength = numericModelInfo(info, prefix + "embedding_length");
  const fallbackHeadDimension = numericModelInfo(info, prefix + "rope.dimension_count");
  const keyLength = numericModelInfo(info, prefix + "attention.key_length");
  const valueLength = numericModelInfo(info, prefix + "attention.value_length");
  const headDimension = keyLength ?? fallbackHeadDimension ?? (
    embeddingLength && heads ? embeddingLength / heads : null
  );
  const actualValueLength = valueLength ?? headDimension;

  if (!layers || !kvHeads || !headDimension || !actualValueLength) return null;

  // Ollama defaults to an FP16 KV cache: two bytes per K/V element.
  const bytes = layers * kvHeads * (headDimension + actualValueLength) * 2;
  return Number.isFinite(bytes) && bytes > 0 ? Math.ceil(bytes) : null;
}

export async function getModelContextInfo(
  baseUrl: string,
  model: string,
): Promise<ModelContextInfo> {
  const [showResponse, tagsResponse, runningResponse, memory] = await Promise.all([
    fetch(baseUrl + "/api/show", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ model }),
    }),
    fetch(baseUrl + "/api/tags").catch(() => null),
    fetch(baseUrl + "/api/ps").catch(() => null),
    getSystemMemory(),
  ]);

  if (!showResponse.ok) {
    const details = await showResponse.text().catch(() => "");
    throw new Error(
      "Ollama konnte Modellinformationen nicht laden (HTTP " +
        showResponse.status +
        (details ? ": " + details : "") +
        ").",
    );
  }

  const showData = (await showResponse.json()) as ShowResponse;
  const modelInfo = showData.model_info ?? {};
  const architecture =
    typeof modelInfo["general.architecture"] === "string"
      ? modelInfo["general.architecture"]
      : "";
  const modelMaxContextLength = readModelContextLength(modelInfo, architecture);

  const tagsData = tagsResponse?.ok
    ? ((await tagsResponse.json()) as TagsResponse)
    : null;
  const installedModel = (tagsData?.models ?? []).find(
    (entry) => entry.name === model || entry.model === model,
  );

  const runningData = runningResponse?.ok
    ? ((await runningResponse.json()) as RunningModelsResponse)
    : null;
  const runningModel = (runningData?.models ?? []).find(
    (entry) => entry.name === model || entry.model === model,
  );
  const modelAlreadyLoaded = Boolean(runningModel);

  // If weights are not loaded, reserve their on-disk size plus a modest runtime margin.
  // If they are loaded, MemAvailable already reflects the memory currently in use.
  const modelSize = runningModel?.size ?? installedModel?.size ?? 0;
  const estimatedModelReservationBytes = modelAlreadyLoaded
    ? 0
    : modelSize > 0
      ? Math.ceil(modelSize * 1.15)
      : Math.max(2 * GIB, Math.ceil(memory.totalBytes * 0.25));

  const systemReserveBytes = Math.max(GIB, Math.ceil(memory.totalBytes * 0.18));
  const memoryBudgetBytes = Math.max(
    0,
    memory.availableBytes - systemReserveBytes - estimatedModelReservationBytes,
  );

  const metadataKvEstimate = architecture
    ? estimateKvBytesPerToken(modelInfo, architecture)
    : null;
  const usedConservativeKvEstimate = metadataKvEstimate === null;
  const estimatedKvBytesPerToken = metadataKvEstimate ?? UNKNOWN_KV_BYTES_PER_TOKEN;

  const modelLimit = modelMaxContextLength ?? UNKNOWN_MODEL_CONTEXT_LIMIT;
  const memoryLimit = Math.floor(
    memoryBudgetBytes / (estimatedKvBytesPerToken * KV_CACHE_SAFETY_FACTOR),
  );
  const safeContextLength = Math.max(
    0,
    Math.min(modelLimit, Math.floor(memoryLimit / 1024) * 1024),
  );

  return {
    modelMaxContextLength,
    safeContextLength,
    availableMemoryBytes: memory.availableBytes,
    totalMemoryBytes: memory.totalBytes,
    estimatedKvBytesPerToken,
    estimatedModelReservationBytes,
    estimatedCacheBytesAtLimit: Math.ceil(
      safeContextLength * estimatedKvBytesPerToken * KV_CACHE_SAFETY_FACTOR,
    ),
    modelAlreadyLoaded,
    usedConservativeKvEstimate,
  };
}

interface ThinkingConfig {
  value?: ThinkValue;
  mode: ThinkingMode;
}

const thinkingConfigCache = new Map<string, ThinkingConfig>();

async function getThinkingConfig(baseUrl: string, model: string): Promise<ThinkingConfig> {
  const cacheKey = `${baseUrl}::${model}`;
  const cached = thinkingConfigCache.get(cacheKey);
  if (cached) return cached;

  let config: ThinkingConfig = { mode: "default" };
  try {
    const response = await fetch(`${baseUrl}/api/show`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ model }),
    });

    if (response.ok) {
      const data = (await response.json()) as ShowResponse;
      const values = data.thinking?.values;
      if (Array.isArray(values) && values.length > 0) {
        if (values.includes(true)) {
          config = { value: true, mode: "enabled" };
        } else {
          const levels = values.filter((value): value is string => typeof value === "string");
          if (levels.length > 0) {
            const defaultValue = data.thinking?.default;
            const selectedLevel =
              typeof defaultValue === "string" && levels.includes(defaultValue)
                ? defaultValue
                : levels.includes("low")
                  ? "low"
                  : levels[0]!;
            config = { value: selectedLevel, mode: "enabled" };
          } else if (values.includes(false)) {
            config = { value: false, mode: "unsupported" };
          }
        }
      }
    }
  } catch {
    // Older Ollama versions may not expose thinking metadata; use the model default.
  }

  thinkingConfigCache.set(cacheKey, config);
  return config;
}

interface ChatChunk {
  message?: {
    role?: string;
    content?: string;
    thinking?: string;
    tool_calls?: OllamaToolCall[];
  };
  done?: boolean;
  error?: string;
  eval_count?: number;
  load_duration?: number;
  eval_duration?: number;
  total_duration?: number;
}

interface NonStreamingChatResponse {
  message?: {
    content?: string;
  };
  error?: string;
}

export interface ChatMetrics {
  loadDurationSeconds: number | null;
  generationDurationSeconds: number | null;
  tokensPerSecond: number | null;
  totalDurationSeconds: number;
  completionTokens: number | null;
}

export interface StreamChatResult {
  answer: string;
  thinkingMode: ThinkingMode;
  metrics: ChatMetrics;
  toolCalls: OllamaToolCall[];
}

export async function listModels(baseUrl: string): Promise<string[]> {
  const response = await fetch(`${baseUrl}/api/tags`);

  if (!response.ok) {
    throw new Error(`Ollama returned HTTP ${response.status} while listing models.`);
  }

  const data = (await response.json()) as TagsResponse;
  return (data.models ?? [])
    .map((model) => model.name ?? model.model ?? "")
    .filter((name): name is string => name.length > 0)
    .sort((a, b) => a.localeCompare(b));
}


/**
 * Immediately unloads a model from Ollama's memory.
 * Ollama unloads the named model when the prompt is empty and keep_alive is 0.
 */
export async function unloadModel(baseUrl: string, model: string): Promise<void> {
  const response = await fetch(`${baseUrl}/api/generate`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      model,
      prompt: "",
      keep_alive: 0,
      stream: false,
    }),
  });

  if (!response.ok) {
    const details = await response.text().catch(() => "");
    throw new Error(
      `Ollama returned HTTP ${response.status} while unloading ${model}${details ? `: ${details}` : ""}`,
    );
  }

  // Wait for Ollama to finish the unload before another model can load.
  await response.json();
}

export interface StreamChatOptions {
  baseUrl: string;
  model: string;
  messages: OllamaMessage[];
  contextLength: number;
  onToken: (token: string) => void;
  onThinking: (token: string) => void;
  onThinkingMode: (mode: ThinkingMode) => void;
  tools?: OllamaToolDefinition[];
  signal?: AbortSignal;
}

export async function streamChat(options: StreamChatOptions): Promise<StreamChatResult> {
  const startedAt = performance.now();
  const thinkingConfig = await getThinkingConfig(options.baseUrl, options.model);
  options.onThinkingMode(thinkingConfig.mode);

  const response = await fetch(`${options.baseUrl}/api/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/x-ndjson",
    },
    signal: options.signal,
    body: JSON.stringify({
      model: options.model,
      messages: options.messages,
      stream: true,
      ...(options.tools?.length ? { tools: options.tools } : {}),
      ...(thinkingConfig.value !== undefined ? { think: thinkingConfig.value } : {}),
      keep_alive: "2m",
      options: {
        num_ctx: options.contextLength,
      },
    }),
  });

  if (!response.ok) {
    const details = await response.text().catch(() => "");
    throw new Error(
      `Ollama returned HTTP ${response.status}${details ? `: ${details}` : ""}`,
    );
  }

  if (!response.body) {
    throw new Error("Ollama returned an empty response stream.");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let answer = "";
  let thinking = "";
  let toolCalls: OllamaToolCall[] = [];
  let completionTokens: number | null = null;
  let loadDuration: number | null = null;
  let evalDuration: number | null = null;
  let totalDuration: number | null = null;

  const consumeLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let chunk: ChatChunk;
    try {
      chunk = JSON.parse(trimmed) as ChatChunk;
    } catch {
      throw new Error(`Invalid Ollama stream event: ${trimmed.slice(0, 160)}`);
    }

    if (chunk.error) {
      throw new Error(chunk.error);
    }

    if (chunk.done) {
      completionTokens = typeof chunk.eval_count === "number" ? chunk.eval_count : null;
      loadDuration = typeof chunk.load_duration === "number" ? chunk.load_duration : null;
      evalDuration = typeof chunk.eval_duration === "number" ? chunk.eval_duration : null;
      totalDuration = typeof chunk.total_duration === "number" ? chunk.total_duration : null;
    }

    if (chunk.message?.tool_calls?.length) {
      toolCalls = chunk.message.tool_calls;
    }

    const thinkingToken = chunk.message?.thinking ?? "";
    if (thinkingToken) {
      thinking += thinkingToken;
      options.onThinking(thinkingToken);
    }

    const token = chunk.message?.content ?? "";
    if (token) {
      answer += token;
      options.onToken(token);
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        consumeLine(line);
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      consumeLine(buffer);
    }
  } finally {
    reader.releaseLock();
  }

  const elapsedSeconds = Math.max(0.001, (performance.now() - startedAt) / 1000);
  const totalDurationSeconds =
    totalDuration !== null && totalDuration > 0 ? totalDuration / 1_000_000_000 : elapsedSeconds;
  const loadDurationSeconds =
    loadDuration !== null && loadDuration >= 0 ? loadDuration / 1_000_000_000 : null;
  const generationDurationSeconds =
    evalDuration !== null && evalDuration >= 0 ? evalDuration / 1_000_000_000 : null;
  const tokensPerSecond =
    completionTokens !== null && evalDuration !== null && evalDuration > 0
      ? completionTokens / (evalDuration / 1_000_000_000)
      : null;

  return {
    answer,
    thinkingMode: thinkingConfig.mode,
    toolCalls,
    metrics: {
      loadDurationSeconds,
      generationDurationSeconds,
      tokensPerSecond,
      totalDurationSeconds,
      completionTokens,
    },
  };
}


export interface CompactionResult {
  compacted: boolean;
  messages: OllamaMessage[];
  summary: string | null;
  removedMessages: number;
  keptMessages: number;
  retainedStartIndex: number | null;
}

/** Approximate estimate used only for compaction thresholds; Ollama does not expose a tokenizer API. */
export function estimateTokenCount(messages: OllamaMessage[]): number {
  return Math.ceil(messages.reduce((total, message) => total + message.content.length, 0) / 4);
}

export function shouldCompactConversation(
  messages: OllamaMessage[],
  contextLength: number,
): boolean {
  return estimateTokenCount(messages) >= Math.floor(contextLength * 0.72);
}

/**
 * Summarizes the older part of a conversation and keeps a recent tail verbatim.
 * The retained tail scales with the configured context window, unlike OpenCode's
 * 15k-token default, which is too large for PiCode's typical local models.
 */
export async function compactConversation(options: {
  baseUrl: string;
  model: string;
  messages: OllamaMessage[];
  contextLength: number;
  force?: boolean;
  keepTokens?: number;
}): Promise<CompactionResult> {
  const messages = options.messages;
  const systemMessages = messages.filter((message) => message.role === "system");
  const dialogue = messages.filter((message) => message.role !== "system");
  const estimate = estimateTokenCount(messages);

  if (!options.force && estimate < Math.floor(options.contextLength * 0.72)) {
    return {
      compacted: false,
      messages,
      summary: null,
      removedMessages: 0,
      keptMessages: dialogue.length,
      retainedStartIndex: null,
    };
  }

  if (dialogue.length < 3) {
    return {
      compacted: false,
      messages,
      summary: null,
      removedMessages: 0,
      keptMessages: dialogue.length,
      retainedStartIndex: null,
    };
  }

  const configuredKeepTokens = Number.parseInt(
    process.env.PICODE_COMPACTION_KEEP_TOKENS ?? "",
    10,
  );
  const requestedKeepTokens = options.keepTokens ??
    (Number.isInteger(configuredKeepTokens) && configuredKeepTokens > 0
      ? configuredKeepTokens
      : undefined);
  const maximumKeepTokens = Math.max(128, Math.floor(options.contextLength * 0.75));
  const defaultKeepTokens = Math.max(
    256,
    Math.min(2048, Math.floor(options.contextLength * 0.25)),
  );
  const keepTokens = Math.max(
    128,
    Math.min(maximumKeepTokens, requestedKeepTokens ?? defaultKeepTokens),
  );
  let splitIndex = dialogue.length;
  let keptTokens = 0;
  for (let index = dialogue.length - 1; index >= 0; index -= 1) {
    const message = dialogue[index]!;
    keptTokens += estimateTokenCount([message]);
    splitIndex = index;
    if (keptTokens >= keepTokens && message.role === "user") break;
  }

  if (splitIndex <= 0) {
    return {
      compacted: false,
      messages,
      summary: null,
      removedMessages: 0,
      keptMessages: dialogue.length,
      retainedStartIndex: null,
    };
  }

  const olderMessages = dialogue.slice(0, splitIndex);
  const recentMessages = dialogue.slice(splitIndex);
  const summaryPrompt: OllamaMessage = {
    role: "system",
    content:
      "Du bist der Compaction-Komprimierer von PiCode. Erstelle eine präzise, eigenständig verständliche Handoff-Zusammenfassung auf Deutsch, mit der ein anderer Agent die Arbeit ohne den alten Chat fortsetzen kann. Berücksichtige ausdrücklich auch frühere Compaction-Zusammenfassungen und führe sie mit den seitdem hinzugekommenen Informationen zusammen; ältere Zusammenfassungen dürfen nicht einfach verloren gehen. Bewahre Ziele und Anforderungen, getroffene Entscheidungen, erledigte Arbeit, aktive oder laufende Arbeit, Blocker, nächste Schritte sowie relevante Dateien. Erhalte exakte Modellnamen, Dateipfade, Befehle, Konfigurationswerte und Zahlen, wenn sie wichtig sind. Unterscheide klar zwischen erledigt, aktiv und offen. Die aktuelle Benutzeranfrage wird nach der Compaction separat an den Kontext angehängt und gehört nicht in diese Summary. Erfinde nichts; kennzeichne Unbekanntes als unbekannt. Nutze exakt diese Markdown-Abschnitte: ## Objective, ## Decisions, ## Completed work, ## Active work, ## Blockers, ## Next move, ## Relevant files. Schreibe bei nicht vorhandenen Informationen 'Keine bekannt'. Gib ausschließlich die Zusammenfassung aus.",
  };

  const response = await fetch(options.baseUrl + "/api/chat", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      model: options.model,
      messages: [
        summaryPrompt,
        ...systemMessages,
        ...olderMessages,
      ],
      stream: false,
      think: false,
      keep_alive: "2m",
      options: {
        num_ctx: options.contextLength,
        num_predict: Math.max(256, Math.min(1024, Math.floor(options.contextLength * 0.15))),
      },
    }),
  });

  if (!response.ok) {
    const details = await response.text().catch(() => "");
    throw new Error(
      "Compaction fehlgeschlagen: Ollama HTTP " +
        response.status +
        (details ? ": " + details : ""),
    );
  }

  const result = (await response.json()) as NonStreamingChatResponse;
  if (result.error) throw new Error(result.error);
  const summary = result.message?.content?.trim();
  if (!summary) throw new Error("Das Modell hat keine Compaction-Zusammenfassung geliefert.");

  const originalSystem = systemMessages[0];
  const checkpoint: OllamaMessage = {
    role: "system",
    content:
      "ZUSAMMENFASSUNG DES ÄLTEREN GESPRÄCHS (durch Compaction erstellt):\n\n" + summary,
  };

  return {
    compacted: true,
    messages: [
      ...(originalSystem ? [originalSystem] : []),
      checkpoint,
      ...recentMessages,
    ],
    summary,
    removedMessages: olderMessages.length,
    keptMessages: recentMessages.length,
    retainedStartIndex: systemMessages.length + splitIndex,
  };
}
