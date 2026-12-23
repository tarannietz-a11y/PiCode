import type { OllamaToolDefinition } from "../ollama";

export interface QuestionOption {
  label: string;
  description: string;
}

export interface ProjectQuestion {
  header: string;
  question: string;
  options: QuestionOption[];
  multiple: boolean;
}

export interface QuestionsArguments {
  questions: ProjectQuestion[];
}

export interface QuestionAnswer {
  question: string;
  selectedOptions: string[];
  customAnswer?: string;
}

export const QUESTIONS_TOOL: OllamaToolDefinition = {
  type: "function",
  function: {
    name: "questions",
    description:
      "Ask the user structured, interactive questions about their project. Use this when an important project decision, requirement, preference, or constraint is unclear and the answer changes the plan. Ask 1 to 5 concise questions in one call. Give 2 to 5 concrete options per question, each with a short description. For every question, explicitly set multiple to true or false. Set multiple=true when several options can be valid at the same time (for example, desired features, platforms, or kinds of content); set multiple=false when the user should choose exactly one alternative. Do not use multiple choice just because several options are listed. Do not ask about information already provided.",
    parameters: {
      type: "object",
      required: ["questions"],
      properties: {
        questions: {
          type: "array",
          minItems: 1,
          maxItems: 5,
          description: "The questions to ask the user, in the order they should be answered.",
          items: {
            type: "object",
            required: ["question", "options", "multiple"],
            properties: {
              header: {
                type: "string",
                description: "A short label for this question, ideally no more than 30 characters.",
              },
              question: {
                type: "string",
                description: "The complete question shown to the user.",
              },
              multiple: {
                type: "boolean",
                description: "Required decision for this question: true if the user may select multiple options that can apply simultaneously; false if exactly one option must be chosen.",
              },
              options: {
                type: "array",
                minItems: 2,
                maxItems: 5,
                items: {
                  type: "object",
                  required: ["label", "description"],
                  properties: {
                    label: { type: "string", description: "Short option label." },
                    description: { type: "string", description: "Short explanation of the option." },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};

export function parseQuestionsArguments(value: unknown): QuestionsArguments | null {
  let parsed = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch {
      return null;
    }
  }

  if (!parsed || typeof parsed !== "object" || !("questions" in parsed)) return null;
  const rawQuestions = (parsed as { questions?: unknown }).questions;
  if (!Array.isArray(rawQuestions) || rawQuestions.length < 1 || rawQuestions.length > 5) {
    return null;
  }

  const questions: ProjectQuestion[] = [];
  for (const raw of rawQuestions) {
    if (!raw || typeof raw !== "object") return null;
    const item = raw as Record<string, unknown>;
    if (typeof item.question !== "string" || !item.question.trim()) return null;
    if (!Array.isArray(item.options) || item.options.length < 2 || item.options.length > 5) {
      return null;
    }

    const options: QuestionOption[] = [];
    for (const rawOption of item.options) {
      if (!rawOption || typeof rawOption !== "object") return null;
      const option = rawOption as Record<string, unknown>;
      if (typeof option.label !== "string" || !option.label.trim()) return null;
      if (typeof option.description !== "string") return null;
      options.push({
        label: option.label.trim().slice(0, 100),
        description: option.description.trim().slice(0, 240),
      });
    }

    questions.push({
      header:
        typeof item.header === "string" && item.header.trim()
          ? item.header.trim().slice(0, 40)
          : "Frage " + (questions.length + 1),
      question: item.question.trim().slice(0, 500),
      options,
      multiple: item.multiple === true,
    });
  }

  return { questions };
}

export function buildQuestionsToolResult(answers: QuestionAnswer[], cancelled = false): string {
  return JSON.stringify(
    cancelled
      ? { cancelled: true, reason: "The user cancelled the question flow." }
      : { cancelled: false, answers },
  );
}

export function formatQuestionAnswers(answers: QuestionAnswer[], cancelled = false): string {
  if (cancelled) return "Fragen abgebrochen.";
  return answers
    .map((answer, index) => {
      const selections = answer.selectedOptions.length
        ? answer.selectedOptions.join(", ")
        : "Keine Auswahl";
      const custom = answer.customAnswer ? " · Eigene Antwort: " + answer.customAnswer : "";
      return (index + 1) + ". " + answer.question + "\n   " + selections + custom;
    })
    .join("\n");
}
