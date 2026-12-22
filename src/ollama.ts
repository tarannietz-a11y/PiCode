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

export interface StreamChatOptions {
  baseUrl: string;
  model: string;
  messages: OllamaMessage[];
  contextLength: number;
  onToken: (token: string) => void;
  signal?: AbortSignal;
}

export async function streamChat(options: StreamChatOptions): Promise<string> {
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
      keep_alive: "30m",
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

  return answer;
}
