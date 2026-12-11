/**
 * Parse a SQL migration file into UP and DOWN sections.
 * Format:
 *   -- UP
 *   CREATE TABLE ...;
 *   -- DOWN
 *   DROP TABLE ...;
 *
 * A marker must sit on its own line, so a comment such as
 * `-- Downstream jobs read this table` does not end the UP section.
 *
 * A line that looks like a marker but has more text (`-- DOWN: rollback`,
 * `-- UP (create users)`) is reported in `ambiguousMarkers` rather than
 * guessed at: read as a comment, it would put the rollback SQL into the UP
 * section. It counts when the text after the word starts with punctuation,
 * or when the file has no real marker of that kind.
 */

export interface ParsedMigration {
  up: string;
  down: string;
  /** 1-based file line where the UP SQL starts (0 when there is no UP section). */
  upLine: number;
  /** 1-based file line where the DOWN SQL starts (0 when there is no DOWN section). */
  downLine: number;
  /** Lines that look like a marker but are not one (1-based file line, marker word). */
  ambiguousMarkers: { line: number; marker: 'up' | 'down' }[];
}

const UP_MARKER = /^[ \t]*--[ \t]*UP[ \t\r]*$/im;
const DOWN_MARKER = /^[ \t]*--[ \t]*DOWN[ \t\r]*$/im;
const MARKER_LIKE = /^[ \t]*--[ \t]*(UP|DOWN)\b[ \t]*([^\r\n]*)\r?$/gim;

function lineAt(content: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) if (content[i] === '\n') line++;
  return line;
}

/** Trimmed section text and the file line of its first non-blank character. */
function section(content: string, start: number, end: number): { text: string; line: number } {
  const raw = content.slice(start, end);
  const lead = raw.length - raw.trimStart().length;
  const text = raw.trim();
  return { text, line: text ? lineAt(content, start + lead) : 0 };
}

export function parseMigration(input: string): ParsedMigration {
  // Editors on Windows often save a UTF-8 byte order mark; it would stop the
  // first line from matching a marker. It holds no newline, so line numbers
  // are unchanged.
  const content = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const up = UP_MARKER.exec(content);
  const down = DOWN_MARKER.exec(content);

  let upPart = { text: '', line: 0 };
  let downPart = { text: '', line: 0 };

  if (up) {
    const start = up.index + up[0].length;
    const end = down && down.index > up.index ? down.index : content.length;
    upPart = section(content, start, end);
  }
  if (down) {
    downPart = section(content, down.index + down[0].length, content.length);
  }

  const ambiguousMarkers: ParsedMigration['ambiguousMarkers'] = [];
  for (const m of content.matchAll(MARKER_LIKE)) {
    const rest = m[2].trim();
    if (!rest) continue; // the real marker
    const marker = m[1].toLowerCase() === 'up' ? 'up' : 'down';
    const hasMarker = marker === 'up' ? up !== null : down !== null;
    if (/^[^\w\s]/.test(rest) || !hasMarker) {
      ambiguousMarkers.push({ line: lineAt(content, m.index ?? 0), marker });
    }
  }

  return {
    up: upPart.text,
    down: downPart.text,
    upLine: upPart.line,
    downLine: downPart.line,
    ambiguousMarkers,
  };
}

/**
 * Generate a timestamped migration filename.
 */
export function generateMigrationName(description: string): string {
  const timestamp = new Date()
    .toISOString()
    .replace(/[-:T]/g, '')
    .slice(0, 14);
  const slug = description
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
  return `${timestamp}_${slug}.sql`;
}
