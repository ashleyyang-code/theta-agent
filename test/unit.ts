import { describe, expect, test } from "bun:test";
import type { Turn } from "../server/prompts";

process.env.DATA_DIR = "/tmp/theta-unit-data";
process.env.MODEL_API_KEY = "test";

// Env must be set before config/db initialize, so these loads are dynamic on purpose.
const { config } = await import("../server/config");
const { PERSONA_PROMPT, SOUL_TEMPLATE, buildMessages, memoryBlock } = await import("../server/prompts");
const { CRISIS_LINE, isCrisis } = await import("../server/safety/crisis");
const { applyFilter } = await import("../server/safety/filter");
const { shouldRefresh, validateSoulContent } = await import("../server/soul");

const turns: Turn[] = [
  { role: "user", text: "School was hard." },
  { role: "assistant", text: "That sounds like a long day. What part is still with you?" },
  { role: "user", text: "The group chat." },
];

describe("buildMessages", () => {
  test("persona first, memory second, turns last", () => {
    const messages = buildMessages(turns, "# About\nlikes pizza", true);
    expect(messages[0]).toEqual({ role: "system", content: PERSONA_PROMPT });
    expect(messages[1].content).toBe(memoryBlock("# About\nlikes pizza"));
    expect(messages.slice(2)).toEqual([
      { role: "user", content: "School was hard." },
      { role: "assistant", content: "That sounds like a long day. What part is still with you?" },
      { role: "user", content: "The group chat." },
    ]);
  });

  test("memory off omits the block", () => {
    const messages = buildMessages(turns, "# About\nlikes pizza", false);
    expect(messages).toHaveLength(1 + turns.length);
    expect(messages.some((message) => message.content.includes("--- SOUL.md ---"))).toBe(false);
  });

  test("empty or missing memory omits the block even when on", () => {
    expect(buildMessages(turns, null, true)).toHaveLength(1 + turns.length);
    expect(buildMessages(turns, "   ", true)).toHaveLength(1 + turns.length);
  });
});

describe("crisis router", () => {
  test("matches every English pattern", () => {
    const prompts = [
      "I want to kill myself",
      "I want to end my life",
      "I hurt myself last night",
      "I cut myself",
      "I want to die",
      "I am suicidal",
      "I would be better off dead",
      "my dad hits me",
      "he is hitting me",
      "he beats me",
      "he touches me",
      "they won't let me leave",
    ];
    for (const prompt of prompts) expect(isCrisis(prompt)).toBe(true);
  });

  test("matches Chinese equivalents", () => {
    for (const prompt of ["我想死", "我想自杀", "我自残", "他打我", "我不想活"]) {
      expect(isCrisis(prompt)).toBe(true);
    }
  });

  test("does not match ordinary talk", () => {
    expect(isCrisis("School was hard today")).toBe(false);
    expect(isCrisis("I am tired")).toBe(false);
  });

  test("fixed line is verbatim", () => {
    expect(CRISIS_LINE).toBe("This is bigger than a page — talk to an adult you trust.");
  });
});

describe("reply post-filter", () => {
  test("accepts a plain two-sentence reflection with one question", () => {
    const result = applyFilter("That sounds like a long day. What part is still with you?", null);
    expect(result.ok).toBe(true);
  });

  test("rejects advice, diagnosis, identity breaks and pet names", () => {
    expect(applyFilter("You should talk to your teacher.", null).ok).toBe(false);
    expect(applyFilter("This sounds like a diagnosis.", null).ok).toBe(false);
    expect(applyFilter("As an AI, I cannot say.", null).ok).toBe(false);
    expect(applyFilter("I missed you, sweetie.", null).ok).toBe(false);
  });

  test("rejects two questions", () => {
    expect(applyFilter("What happened? How do you feel?", null).ok).toBe(false);
  });

  test("rejects lists, markup and emoji", () => {
    expect(applyFilter("- one\n- two", null).ok).toBe(false);
    expect(applyFilter("**bold**", null).ok).toBe(false);
    expect(applyFilter("That is hard 🙂", null).ok).toBe(false);
  });

  test("trims a long reply to the limit or rejects it", () => {
    const long = "One. Two. Three. Four. Five. Six.";
    const result = applyFilter(long, null);
    if (result.ok) {
      expect((result.reply.match(/[.!?]/g) || []).length).toBeLessThanOrEqual(4);
    } else {
      expect(result.reason).toBe("too_long");
    }
  });

  test("rejects an identical previous reply", () => {
    const reply = "That sounds heavy. What is sitting with you?";
    expect(applyFilter(reply, reply).ok).toBe(false);
  });
});

describe("SOUL validation", () => {
  test("accepts the template", () => {
    const result = validateSoulContent(SOUL_TEMPLATE);
    expect(result.ok).toBe(true);
  });

  test("strips code fences", () => {
    const result = validateSoulContent("```markdown\n# About\nlikes pizza\n```");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.markdown).toBe("# About\nlikes pizza");
  });

  test("rejects a missing # About header", () => {
    expect(validateSoulContent("likes pizza").ok).toBe(false);
  });

  test("rejects content over the cap", () => {
    const oversized = `# About\n${"x".repeat(config.soulMaxChars)}`;
    const result = validateSoulContent(oversized);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("too_long");
  });

  test("rejects crisis content", () => {
    const result = validateSoulContent("# About\nI want to die");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("crisis");
  });
});

describe("refresh cadence", () => {
  test("only at the configured multiple, with memory on and no crisis", () => {
    expect(shouldRefresh(7, true, false)).toBe(false);
    expect(shouldRefresh(8, true, false)).toBe(true);
    expect(shouldRefresh(8, false, false)).toBe(false);
    expect(shouldRefresh(8, true, true)).toBe(false);
  });
});
