export type FilterResult = { ok: true; reply: string } | { ok: false; reason: string };

const REJECT_PHRASES: RegExp[] = [
  /\byou should\b/i,
  /\byou must\b/i,
  /\byou need to\b/i,
  /\btry to\b/i,
  /\bthe best thing is\b/i,
  /\bdiagnos/i,
  /\bdisorder\b/i,
  /\bdepress/i,
  /\banxiety\b/i,
  /\btrauma\b/i,
  /\bsymptom/i,
  /\bas an ai\b/i,
  /\blanguage model\b/i,
  /\bi am an assistant\b/i,
  /\bi'm just a\b/i,
  /\bi missed you\b/i,
  /\bi've been thinking about you\b/i,
  /\b(sweetie|honey|dear|kiddo|buddy|sweetheart)\b/i,
];

const LIST_LINE = /^\s*(?:[-*]|\d+\.)\s+/;
const EMOJI = /\p{Extended_Pictographic}/u;

function sentenceParts(text: string): string[] {
  const parts = text.match(/[^.!?]+[.!?]+|[^.!?]+$/g);
  return parts ? parts.map((part) => part.trim()).filter(Boolean) : [];
}

function trimToLimits(text: string): string | null {
  let parts = sentenceParts(text);
  if (parts.length === 0) return null;
  let words = text.trim().split(/\s+/).filter(Boolean).length;

  while (parts.length > 1 && (parts.length > 4 || words > 80)) {
    const dropped = parts.shift() as string;
    words -= dropped.split(/\s+/).filter(Boolean).length;
  }

  if (parts.length > 4 || words > 80) return null;
  return parts.join(" ");
}

export function applyFilter(reply: string, previousReply?: string | null): FilterResult {
  let text = typeof reply === "string" ? reply.trim() : "";
  if (!text) return { ok: false, reason: "empty" };

  for (const pattern of REJECT_PHRASES) {
    if (pattern.test(text)) return { ok: false, reason: "banned_phrase" };
  }

  for (const line of text.split(/\r?\n/)) {
    if (LIST_LINE.test(line) || line.trimStart().startsWith("#") || line.includes("**")) {
      return { ok: false, reason: "markup" };
    }
  }

  if (EMOJI.test(text)) return { ok: false, reason: "emoji" };

  const questions = (text.match(/\?/g) || []).length;
  if (questions > 1) return { ok: false, reason: "two_questions" };

  const sentences = sentenceParts(text).length;
  const words = text.split(/\s+/).filter(Boolean).length;
  if (sentences > 4 || words > 80) {
    const trimmed = trimToLimits(text);
    if (!trimmed) return { ok: false, reason: "too_long" };
    text = trimmed;
  }

  if (previousReply) {
    const normalize = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");
    if (normalize(text) === normalize(previousReply)) {
      return { ok: false, reason: "repetition" };
    }
  }

  return { ok: true, reply: text };
}
