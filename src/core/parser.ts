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
 * A line with `--`, optional spaces and the word UP or DOWN that is not a
 * real marker is reported in `ambiguousMarkers` rather than guessed at
 * (`-- DOWN: rollback`, `--- DOWN`, `CREATE TABLE t (id INT); -- DOWN`):
 * read as a comment, it could put the rollback SQL into the UP section.
 * Such a line counts when nothing follows the word, when punctuation
 * follows it (`-- DOWN: note`, but not a compound word such as
 * `-- Up-to-date`), or when the file has no real marker of that kind. A
 * worded comment such as `-- Down the line we may split this` is left alone
 * when the real marker is present, and so is anything above the first real
 * marker, which belongs to neither section. The check is textual: a line
 * inside a block comment or a string counts too.
 */

import { splitStatements } from './sql.js';

export interface ParsedMigration {
  up: string;
  down: string;
  /** 1-based file line where the UP SQL starts (0 when there is no UP section). */
  upLine: number;
  /** 1-based file line where the DOWN SQL starts (0 when there is no DOWN section). */
  downLine: number;
  /** 1-based file line of the `-- UP` marker (0 when there is none). */
  upMarkerLine: number;
  /** 1-based file line of the `-- DOWN` marker (0 when there is none). */
  downMarkerLine: number;
  /** Lines that look like a marker but are not one (1-based file line, marker word). */
  ambiguousMarkers: { line: number; marker: 'up' | 'down' }[];
}

const UP_MARKER = /^[ \t]*--[ \t]*UP[ \t\r]*$/im;
const DOWN_MARKER = /^[ \t]*--[ \t]*DOWN[ \t\r]*$/im;
// `--`, any spaces but a line break (no-break space included), then the word.
const MARKER_LIKE = /--[^\S\r\n]*(UP|DOWN)\b([^\r\n]*)/gi;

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
    // A file written DOWN first: DOWN ends where UP starts.
    const end = up && up.index > down.index ? up.index : content.length;
    downPart = section(content, down.index + down[0].length, end);
  }

  const upMarkerLine = up ? lineAt(content, up.index) : 0;
  const downMarkerLine = down ? lineAt(content, down.index) : 0;
  // With both markers present, text above the first one is in no section.
  const firstMarker = up && down ? Math.min(up.index, down.index) : 0;
  const ambiguousMarkers: ParsedMigration['ambiguousMarkers'] = [];
  for (const m of content.matchAll(MARKER_LIKE)) {
    const at = m.index ?? 0;
    if (at < firstMarker) continue;
    const marker = m[1].toLowerCase() === 'up' ? 'up' : 'down';
    const line = lineAt(content, at);
    const rest = m[2].trim();
    const realLine = marker === 'up' ? upMarkerLine : downMarkerLine;
    if (!rest && line === realLine) continue; // the real marker
    const punctuation = /^[^\w\s]/.test(rest) && !/^[-'’][A-Za-z]/.test(m[2]);
    if (!rest || punctuation || realLine === 0) ambiguousMarkers.push({ line, marker });
  }

  return {
    up: upPart.text,
    down: downPart.text,
    upLine: upPart.line,
    downLine: downPart.line,
    upMarkerLine,
    downMarkerLine,
    ambiguousMarkers,
  };
}

/**
 * Whether the file opens as a migra migration: a `-- UP` marker line that is
 * a real comment (not text in a string or a block comment) with no statement
 * before it. Used by `migra lint` for files outside `migrationsDir`, so that
 * a marker-like comment further down never hides the SQL above it.
 */
export function startsWithUpMarker(input: string): boolean {
  const content = input.replace(/^\uFEFF/, '');
  const up = UP_MARKER.exec(content);
  // No segment before the marker: no statement, and no string or block comment left open.
  return up !== null && splitStatements(content.slice(0, up.index), 'mysql').length === 0;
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
