/**
 * Curated answers for when the model is down, closed, or filtered.
 * Draft copy: Ashley, Kate and Linda own the final eight entries (§6.3 / D7).
 * Every entry is at most two sentences and ends with exactly one question.
 */
interface FallbackEntry {
  keywords: RegExp[];
  reply: string;
}

const ENTRIES: FallbackEntry[] = [
  {
    keywords: [/\bschool\b/i, /\bexam\b/i, /\bclass\b/i, /\bgrade/i, /\bhomework\b/i, /\bteacher\b/i],
    reply: "School can take up more room than it looks like from outside. What part of it is still sitting with you?",
  },
  {
    keywords: [/\bfriend/i, /\bfriends\b/i, /\bgroup chat\b/i, /\bthey\b/i, /\bclassmate\b/i],
    reply: "That sounds like something that stays with you after the moment passes. What do you wish you could say to them?",
  },
  {
    keywords: [/\bfamily\b/i, /\bmom\b/i, /\bdad\b/i, /\bparents?\b/i, /\bbrother\b/i, /\bsister\b/i, /\bhome\b/i],
    reply: "Home can be the hardest place to say the true thing. What part of it feels heaviest right now?",
  },
  {
    keywords: [/\btired\b/i, /\bexhausted\b/i, /\bsleep\b/i, /\bcan't sleep\b/i, /\bno energy\b/i],
    reply: "Being that tired makes everything else louder. What has been taking the most out of you?",
  },
  {
    keywords: [/\bangry\b/i, /\bannoyed\b/i, /\bmad\b/i, /\bfrustrat/i, /\birritat/i],
    reply: "That anger sounds like it is pointing at something real. What set it off today?",
  },
  {
    keywords: [/\blonely\b/i, /\balone\b/i, /\bno one\b/i, /\bnobody\b/i, /\bisolated\b/i],
    reply: "Feeling alone in a room full of people is its own kind of tired. What would feeling less alone look like right now?",
  },
  {
    keywords: [/\bproud\b/i, /\bgood\b/i, /\bdid it\b/i, /\bfinally\b/i, /\bhappy\b/i],
    reply: "You noticed something that went right, and that matters. What made this one different?",
  },
  {
    keywords: [],
    reply: "I'm here, and I'm listening. What part of that is sitting heaviest right now?",
  },
];

export function fallbackReply(text: string): string {
  const source = typeof text === "string" ? text : "";
  for (const entry of ENTRIES) {
    if (entry.keywords.some((pattern) => pattern.test(source))) return entry.reply;
  }
  return ENTRIES[ENTRIES.length - 1].reply;
}

export const CLOSED_PREFIX = "The page is resting right now. ";
export const BUSY_REPLY = "One at a time. Try again in a moment.";

export function closedReply(text: string): string {
  return CLOSED_PREFIX + fallbackReply(text);
}
