import { inspect } from 'node:util';

let verbose = false;

/** Set by `--verbose`: print stack traces and let Knex log its own errors. */
export function setVerbose(on: boolean): void {
  verbose = on;
}

export function isVerbose(): boolean {
  return verbose;
}

const CONNECT_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

/**
 * A one-line explanation of an error for the terminal: no stack trace, no
 * Knex install hint, and the parts of a failed connection joined together.
 */
export function errorMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);

  // Node tries every address a host name resolves to (::1 and 127.0.0.1 for
  // localhost) and reports the failures as one AggregateError, whose own
  // message is empty.
  if (err instanceof AggregateError && err.errors.length > 0 && !err.message.trim()) {
    const parts = [...new Set(err.errors.map((e: unknown) => (e instanceof Error ? e.message : String(e))))];
    return connectMessage(parts.join('; '));
  }

  const driver = /^Knex: run\n.*\nCannot find module '([^']+)'/.exec(err.message);
  if (driver) {
    return (
      `Database driver '${driver[1]}' could not be loaded. migra includes the drivers ` +
      'for the clients pg, mysql2 and better-sqlite3: set "client" in migra.json to one of them.'
    );
  }

  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && CONNECT_CODES.has(code)) return connectMessage(err.message);

  return err.message;
}

function connectMessage(detail: string): string {
  return `Could not connect to the database (${detail}).`;
}

/** What to print for an error: the message, plus the stack with `--verbose`. */
export function formatError(err: unknown): string {
  const message = errorMessage(err);
  if (!verbose) return message;
  return `${message}\n\n${inspect(err, { depth: 4 })}`;
}
