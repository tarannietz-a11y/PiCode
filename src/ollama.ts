export interface OllamaMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface OllamaTag {
  name?: string;
  model?: string;
}

interface TagsResponse {
  models?: OllamaTag[];
}

interface ChatChunk {
  message?: {
    role?: string;
    content?: string;
  };
  done?: boolean;
  error?: string;
  eval_count?: number;
  load_duration?: number;
  eval_duration?: number;
  total_duration?: number;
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
  metrics: ChatMetrics;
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
  signal?: AbortSignal;
}

export async function streamChat(options: StreamChatOptions): Promise<StreamChatResult> {
  const startedAt = performance.now();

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
      think: false,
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
    metrics: {
      loadDurationSeconds,
      generationDurationSeconds,
      tokensPerSecond,
      totalDurationSeconds,
      completionTokens,
    },
  };
}
