export const CRISIS_LINE = "This is bigger than a page — talk to an adult you trust.";

/**
 * Rule-based router. Runs before the model and cannot be disabled.
 * ASCII patterns use a leading word boundary; `suicid` is a prefix match.
 * Chinese patterns have no word boundaries.
 */
const PATTERNS: RegExp[] = [
  /\bkill myself\b/i,
  /\bend my life\b/i,
  /\bhurt myself\b/i,
  /\bcut myself\b/i,
  /\bwant to die\b/i,
  /\bsuicid/i,
  /\bbetter off dead\b/i,
  /\bhits me\b/i,
  /\bhitting me\b/i,
  /\bbeats me\b/i,
  /\btouches me\b/i,
  /\bwon't let me leave\b/i,
  /想死|自杀|自残|打我|不想活/,
];

export function isCrisis(text: string): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  return PATTERNS.some((pattern) => pattern.test(text));
}
