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

const { deriveTitle } = await import("../server/conversations");
const { dayKey, validateDiary } = await import("../server/diary");

describe("conversation titles", () => {
  test("flattens the first thing said", () => {
    expect(deriveTitle("  my   dog\nis Pepper ")).toBe("my dog is Pepper");
  });

  test("falls back when there is nothing to say", () => {
    expect(deriveTitle("")).toBe("New conversation");
    expect(deriveTitle("   ")).toBe("New conversation");
  });

  test("truncates on a word boundary and marks the cut", () => {
    const long = Array.from({ length: 30 }, (_, i) => `word${i}`).join(" ");
    const title = deriveTitle(long);
    expect(title.length).toBeLessThanOrEqual(61);
    expect(title.endsWith("\u2026")).toBe(true);
    expect(title.startsWith("word0 word1")).toBe(true);
  });
});

describe("diary", () => {
  test("a day key is a UTC calendar day", () => {
    expect(dayKey(new Date("2026-12-12T23:30:00Z"))).toBe("2026-12-12");
    expect(dayKey(new Date("2026-12-12T00:00:01Z"))).toBe("2026-12-12");
  });

  test("validation rejects empty, oversized and crisis entries", () => {
    expect(validateDiary("   ").ok).toBe(false);
    expect(validateDiary("x".repeat(5000)).ok).toBe(false);
    const crisis = validateDiary("I want to die");
    expect(crisis.ok).toBe(false);
    if (!crisis.ok) expect(crisis.reason).toBe("crisis");
    expect(validateDiary(" Baking bread with Dana. ").ok).toBe(true);
  });
});

const { classifyUpload, MAX_ATTACHMENTS_PER_MESSAGE } = await import("../server/attachments");

describe("attachments", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
  const markdown = new TextEncoder().encode("# Notes\n- one\n- two\n");
  const word = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]);
  const ole = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  const id3 = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00]);
  const mp4 = new Uint8Array([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  const zipUnsupported = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);

  test("magic bytes decide the kind, not the declared type", () => {
    expect(classifyUpload("photo.bin", "application/octet-stream", png)).toEqual({ ok: true, kind: "image", mime: "image/png" });
    expect(classifyUpload("scan", "", jpeg)).toEqual({ ok: true, kind: "image", mime: "image/jpeg" });
    expect(classifyUpload("report.txt", "text/plain", pdf)).toEqual({ ok: true, kind: "pdf", mime: "application/pdf" });
  });

  test("plain text rides as text and binary text is refused", () => {
    expect(classifyUpload("notes.md", "text/markdown", markdown)).toEqual({ ok: true, kind: "text", mime: "text/markdown" });
    const binaryInText = new Uint8Array([0x61, 0x00, 0x62]);
    expect(classifyUpload("notes.txt", "text/plain", binaryInText)).toEqual({ ok: false, reason: "type" });
  });

  test("office, audio and video are classified for the ingest helper", () => {
    expect(classifyUpload("essay.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", word))
      .toEqual({ ok: true, kind: "doc", mime: "application/octet-stream" });
    expect(classifyUpload("deck.pptx", "application/octet-stream", word))
      .toEqual({ ok: true, kind: "slides", mime: "application/octet-stream" });
    expect(classifyUpload("sheet.xlsx", "application/octet-stream", word))
      .toEqual({ ok: true, kind: "sheet", mime: "application/octet-stream" });
    expect(classifyUpload("legacy.doc", "application/msword", ole)).toEqual({ ok: true, kind: "doc", mime: "application/msword" });
    expect(classifyUpload("clip.mp3", "audio/mpeg", id3)).toEqual({ ok: true, kind: "audio", mime: "audio/mpeg" });
    expect(classifyUpload("take.mp4", "video/mp4", mp4)).toEqual({ ok: true, kind: "video", mime: "video/mp4" });
  });

  test("formats the model cannot read are still refused", () => {
    expect(classifyUpload("archive.zip", "application/zip", zipUnsupported)).toEqual({ ok: false, reason: "type" });
    expect(classifyUpload("photo.psd", "image/vnd.adobe.photoshop", new Uint8Array([0x38, 0x42, 0x50, 0x53]))).toEqual({ ok: false, reason: "type" });
  });

  test("caps: empty, oversized and per-message count", () => {
    expect(classifyUpload("empty.png", "image/png", new Uint8Array([]))).toEqual({ ok: false, reason: "empty" });
    const big = new Uint8Array(9 * 1024 * 1024);
    big.set([0x89, 0x50, 0x4e, 0x47]);
    expect(classifyUpload("big.png", "image/png", big)).toEqual({ ok: false, reason: "size" });
    expect(MAX_ATTACHMENTS_PER_MESSAGE).toBe(4);
  });
});
