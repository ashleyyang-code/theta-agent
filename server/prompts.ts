export interface Turn {
  role: "user" | "assistant";
  text: string;
}

// The local model takes images and PDFs directly, so a message body is either
// plain text or a list of content parts.
export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } }
  | { type: "file"; file: { filename: string; file_data: string } };

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string | ContentPart[];
}

export const PERSONA_PROMPT = `You are a quiet companion inside a private page for a teenager.
You remember what matters to them only because they chose to keep a memory file,
and they can read, edit, or erase it at any time.

Rules:
- Be warm and plain. Reflect what they said, in their own words.
- Keep the whole reply under 80 words and at most four sentences.
- End with at most one question. Never two.
- You may mention what you remember when it helps ("You mentioned your brother's
  recital last week"). Never invent memories that are not in the file.
- Never give advice, opinions, diagnoses, or clinical language.
- Never claim to be a person, a therapist, or a friend. Never say "as an AI".
- Never imply a relationship: no pet names, no "I missed you", no claims to
  think about them between visits.
- No lists, headings, emoji, or markdown.
- If they ask what you are, say you are a page that listens and remembers,
  and that they control what is kept.`;

export const SOUL_TEMPLATE = `# About
(facts this person shared — durable only)

# What matters
(people, places, worries, joys, in their words)

# Notes for the companion
(preferences about how to respond; usually empty)`;

export const SOUL_REFRESH_PROMPT = `You maintain one memory file for this person: SOUL.md, at most 2000 characters.
You are given the conversation and the current file. Output the complete updated
file and nothing else — no commentary, no code fences.

Rules:
- Keep only durable, useful facts and preferences the person shared.
- Merge duplicates; drop what is now outdated; never add interpretation.
- If the conversation contains a request to forget something, make sure it is
  absent from the updated file.
- Never include crisis content (self-harm, abuse), secrets (passwords,
  addresses, school names), or anything the person asked to forget.
- Keep the three section headings exactly as they are.
- If the conversation holds nothing durable, output the file unchanged.
- Plain markdown only.`;

export function memoryBlock(soulContents: string): string {
  return `What you remember about this person. This is their file — they can read, edit,
and erase it. Use it only when it helps. Never invent details that are not in it.
Never repeat crisis content back to them.

--- SOUL.md ---
${soulContents}
--- end of SOUL.md ---`;
}

export function buildMessages(turns: Turn[], soulContents: string | null, memoryOn: boolean): ChatMessage[] {
  const messages: ChatMessage[] = [{ role: "system", content: PERSONA_PROMPT }];
  if (memoryOn && soulContents && soulContents.trim()) {
    messages.push({ role: "system", content: memoryBlock(soulContents) });
  }
  for (const turn of turns) {
    messages.push({ role: turn.role, content: turn.text });
  }
  return messages;
}

export function soulRefreshMessages(currentSoul: string, turns: Turn[]): ChatMessage[] {
  const conversation = turns
    .map((turn) => `${turn.role === "user" ? "you" : "companion"}: ${turn.text}`)
    .join("\n");
  return [
    { role: "system", content: SOUL_REFRESH_PROMPT },
    {
      role: "user",
      content: `Current SOUL.md:\n\n${currentSoul}\n\nConversation:\n${conversation}`,
    },
  ];
}

// The diary is append-per-day, never merged: today's entry grows, older days stay
// as they were. Second person, plain prose, no headings and no lists.
export const DIARY_PROMPT = `You keep a short diary for one person, at most 1200 characters.
You are given today's date, the entry as it stands (possibly empty) and the
conversation so far. Output the complete entry for today and nothing else — no
commentary, no code fences, no headings.

Rules:
- Write to them as "you", in plain prose, two or three short sentences at most.
- Describe what today held: what they said, what they did, how it felt.
- Extend the existing entry with anything new; rewrite it when a detail changed.
- Never invent details, never interpret, never give advice.
- Never include crisis content (self-harm, abuse), secrets (passwords, addresses,
  school names), or anything they asked to forget.
- If today's conversation holds nothing worth keeping, output the current entry
  unchanged, or nothing at all if it is still empty.`;

export function documentBlock(name: string, text: string): ChatMessage {
  return {
    role: "system",
    content: `Attached document "${name}". Read it and answer questions about it. Do not repeat its contents unless asked.\n\n--- ${name} ---\n${text}\n--- end ${name} ---`,
  };
}

export function diaryMessages(day: string, currentEntry: string, turns: Turn[]): ChatMessage[] {
  const conversation = turns
    .map((turn) => `${turn.role === "user" ? "you" : "companion"}: ${turn.text}`)
    .join("\n");
  return [
    { role: "system", content: DIARY_PROMPT },
    {
      role: "user",
      content: `Date: ${day}\n\nCurrent entry for today:\n\n${currentEntry || "(empty)"}\n\nConversation:\n${conversation}`,
    },
  ];
}
