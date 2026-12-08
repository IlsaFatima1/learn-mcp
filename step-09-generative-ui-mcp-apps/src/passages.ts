/** Pure passage splitting — one passage per rule. No DB/bindings. */
export const NUMBERED_RULE = /^\s*(?:\(\d+\)|\d+[.)])\s+/;
export const BULLET = /^\s*(?:[-*+])\s+/;

/**
 * Split a document into one passage per rule.
 * Recognizes numbered rules (1. / 1) / (1)) and bullets; skips markdown headings; falls back to blank-line blocks.
 * `line` is a stable 1-based passage number; for numbered docs it matches the rule number.
 */
export function splitIntoPassages(document: string): Array<{ line: number; content: string }> {
  const text = document.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = text.split("\n");
  const hasNumbered = lines.some((l) => NUMBERED_RULE.test(l));
  const hasBullets = lines.some((l) => BULLET.test(l));

  const raw: string[] = [];

  if (hasNumbered || hasBullets) {
    let current = "";
    for (const line of lines) {
      if (line.trim().startsWith("#")) continue;
      const isNew = NUMBERED_RULE.test(line) || BULLET.test(line);
      if (isNew) {
        if (current.trim()) raw.push(current.trim());
        current = line.replace(NUMBERED_RULE, "").replace(BULLET, "");
      } else if (line.trim() === "") {
        if (current.trim()) current += "\n";
      } else {
        current += (current.trim() ? " " : "") + line.trim();
      }
    }
    if (current.trim()) raw.push(current.trim());
  } else {
    const blocks = text.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean).filter((b) => !b.startsWith("#"));
    if (blocks.length <= 1) {
      for (const line of lines) if (line.trim() && !line.trim().startsWith("#")) raw.push(line.trim());
    } else {
      raw.push(...blocks);
    }
  }

  const cleaned = raw
    .map((r) => r.replace(NUMBERED_RULE, "").replace(BULLET, "").replace(/\s+/g, " ").trim())
    .filter((r) => r.length > 0);

  return cleaned.map((content, i) => ({ line: i + 1, content }));
}
