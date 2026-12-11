import { describe, it, expect, afterEach, vi } from 'vitest';
import type { Knex } from 'knex';
import { getConnection, closeConnection } from '../src/core/connection.js';
import { setVerbose } from '../src/core/errors.js';

type Logged = Knex & { client: { logger: { warn(message: string): void } } };

const open = () => getConnection({ client: 'better-sqlite3', connection: { filename: ':memory:' } }) as Logged;

afterEach(async () => {
  vi.restoreAllMocks();
  setVerbose(false);
  await closeConnection();
});

describe('getConnection: Knex warnings', () => {
  it('drops the failed connect warning, which migra reports itself', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    open().client.logger.warn('Acquire connection error: Error: connect ECONNREFUSED 127.0.0.1:1\n    at x');
    expect(warn).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('still prints any other warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    open().client.logger.warn('.returning() is not supported by sqlite3');
    expect(warn).toHaveBeenCalledWith('.returning() is not supported by sqlite3');
  });

  it('keeps the connect warning with --verbose', () => {
    setVerbose(true);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    open().client.logger.warn('Acquire connection error: boom');
    expect(log.mock.calls.flat().join(' ')).toContain('Acquire connection error: boom');
  });
});
