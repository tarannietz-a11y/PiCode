import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { ChatMetrics, OllamaMessage } from "./ollama";

export interface ChatLine {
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

export interface ChatSession {
  id: string;
  title: string;
  model: string;
  contextLength: number;
  createdAt: number;
  updatedAt: number;
  chat: ChatLine[];
  conversation: OllamaMessage[];
}

export interface AppData {
  version: 1;
  sessions: ChatSession[];
  activeSessionId: string | null;
  contextByModel: Record<string, number>;
}

const dataDirectory =
  process.env.PICODE_DATA_DIR ??
  join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "picode");
const dataFile = join(dataDirectory, "picode.json");
let writeQueue: Promise<void> = Promise.resolve();

export function emptyAppData(): AppData {
  return {
    version: 1,
    sessions: [],
    activeSessionId: null,
    contextByModel: {},
  };
}

export async function loadAppData(): Promise<AppData> {
  try {
    const raw = await readFile(dataFile, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      throw new Error("Die PiCode-Datendatei hat ein ungültiges Format.");
    }
    const value = parsed as Partial<AppData>;
    return {
      version: 1,
      sessions: Array.isArray(value.sessions) ? value.sessions : [],
      activeSessionId:
        typeof value.activeSessionId === "string" ? value.activeSessionId : null,
      contextByModel:
        value.contextByModel && typeof value.contextByModel === "object"
          ? value.contextByModel
          : {},
    };
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
      return emptyAppData();
    }
    throw cause;
  }
}

export function saveAppData(data: AppData): Promise<void> {
  const snapshot = JSON.stringify(data, null, 2);
  const write = writeQueue.catch(() => undefined).then(async () => {
    await mkdir(dirname(dataFile), { recursive: true });
    const temporaryFile = dataFile + "." + process.pid + ".tmp";
    await writeFile(temporaryFile, snapshot, { encoding: "utf8", mode: 0o600 });
    await rename(temporaryFile, dataFile);
  });
  writeQueue = write;
  return write;
}
