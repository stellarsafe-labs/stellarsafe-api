import { afterEach, describe, expect, it, vi } from 'vitest';
import { Indexer } from '../../src/indexer/indexer.js';
import { NotificationDispatcher } from '../../src/modules/notifications/dispatcher.js';

const log = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } as never;

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((r) => (release = r));
  return { promise, release };
}

describe('stop() waits for the running tick', () => {
  afterEach(() => vi.restoreAllMocks());

  it('dispatcher: resolves after the in-flight delivery and starts no new tick', async () => {
    const d = new NotificationDispatcher({} as never, {} as never, {} as never, log, {
      pollIntervalMs: 1,
    } as never);
    const slow = gate();
    let finished = false;
    const priv = d as unknown as {
      deliverDue: () => Promise<number>;
      fanOut: () => Promise<number>;
    };
    const deliverDue = vi.spyOn(priv, 'deliverDue').mockImplementation(async () => {
      await slow.promise;
      finished = true;
      return 0;
    });
    vi.spyOn(priv, 'fanOut').mockResolvedValue(0);

    d.start();
    await vi.waitFor(() => expect(deliverDue).toHaveBeenCalledTimes(1));
    const timeouts = vi.spyOn(globalThis, 'setTimeout');
    const stopped = d.stop();
    let stopDone = false;
    void stopped.then(() => (stopDone = true));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(stopDone).toBe(false);
    expect(timeouts).not.toHaveBeenCalled();

    slow.release();
    await stopped;
    expect(finished).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(deliverDue).toHaveBeenCalledTimes(1);
  });

  it('indexer: resolves after the in-flight tick and starts no new tick', async () => {
    const indexer = new Indexer({} as never, {} as never, log, {
      pollIntervalMs: 1,
    } as never);
    const slow = gate();
    let finished = false;
    const tick = vi.spyOn(indexer, 'tick').mockImplementation(async () => {
      await slow.promise;
      finished = true;
      return { behind: false } as never;
    });

    indexer.start();
    await vi.waitFor(() => expect(tick).toHaveBeenCalledTimes(1));
    const timeouts = vi.spyOn(globalThis, 'setTimeout');
    const stopped = indexer.stop();
    let stopDone = false;
    void stopped.then(() => (stopDone = true));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(stopDone).toBe(false);
    expect(timeouts).not.toHaveBeenCalled();

    slow.release();
    await stopped;
    expect(finished).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(tick).toHaveBeenCalledTimes(1);
  });
});
