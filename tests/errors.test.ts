import { describe, it, expect, afterEach } from 'vitest';
import { errorMessage, formatError, setVerbose } from '../src/core/errors.js';

const refused = (address: string) =>
  Object.assign(new Error(`connect ECONNREFUSED ${address}`), { code: 'ECONNREFUSED' });

afterEach(() => setVerbose(false));

describe('errorMessage', () => {
  it('joins the addresses of a refused connection to localhost (an AggregateError with no message)', () => {
    const err = Object.assign(new AggregateError([refused('::1:5432'), refused('127.0.0.1:5432')], ''), {
      code: 'ECONNREFUSED',
    });
    expect(errorMessage(err)).toBe(
      'Could not connect to the database (connect ECONNREFUSED ::1:5432; connect ECONNREFUSED 127.0.0.1:5432).'
    );
  });

  it('says a refused or unresolved connection is a connection failure', () => {
    expect(errorMessage(refused('127.0.0.1:1'))).toBe(
      'Could not connect to the database (connect ECONNREFUSED 127.0.0.1:1).'
    );
    const dns = Object.assign(new Error('getaddrinfo ENOTFOUND db.invalid'), { code: 'ENOTFOUND' });
    expect(errorMessage(dns)).toBe('Could not connect to the database (getaddrinfo ENOTFOUND db.invalid).');
  });

  it("replaces Knex's install hint and require stack for a driver that cannot load", () => {
    const err = new Error(
      "Knex: run\n$ npm install oracledb --save\nCannot find module 'oracledb'\nRequire stack:\n- /x/knex/lib/dialects/oracledb/index.js"
    );
    const message = errorMessage(err);
    expect(message).toContain("Database driver 'oracledb' could not be loaded");
    expect(message).toContain('pg, mysql2 and better-sqlite3');
    expect(message).not.toContain('Require stack');
    expect(message).not.toContain('\n');
  });

  it('passes any other message through, and stringifies a non-Error', () => {
    expect(errorMessage(new Error('relation "x" does not exist'))).toBe('relation "x" does not exist');
    expect(errorMessage('plain')).toBe('plain');
  });
});

describe('formatError', () => {
  it('prints no stack trace by default', () => {
    const out = formatError(new Error('boom'));
    expect(out).toBe('boom');
  });

  it('adds the stack trace and the cause with --verbose', () => {
    setVerbose(true);
    const out = formatError(new Error('outer', { cause: new Error('inner') }));
    expect(out.startsWith('outer\n\n')).toBe(true);
    expect(out).toMatch(/\n\s+at /);
    expect(out).toContain('inner');
  });
});
