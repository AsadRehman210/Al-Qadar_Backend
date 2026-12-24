import { log } from "./logger";
import { AsyncLocalStorage } from "async_hooks";
import mongoose from "mongoose";

// Every query, save, insertMany, bulkWrite and aggregate started inside
// runInTransaction picks up the transaction's session automatically through
// Mongoose's AsyncLocalStorage, so services never pass `session` around.
mongoose.set("transactionAsyncLocalStorage", true);

let supported = false;
let lastCheck = 0;
let warned = false;
const RECHECK_MS = 60_000;

/**
 * Transactions need a replica set (a single-node one is enough). A "yes" is
 * remembered for good; a "no" is re-checked at most once a minute, so turning
 * the replica set on later starts transactions without a backend restart.
 */
export const transactionsSupported = async (): Promise<boolean> => {
  if (supported) return true;
  if (Date.now() - lastCheck < RECHECK_MS) return false;
  lastCheck = Date.now();
  try {
    const db = mongoose.connection.db;
    if (!db) return false;
    const hello = await db.admin().command({ hello: 1 });
    supported = Boolean(hello.setName);
  } catch {
    lastCheck = 0; // not connected yet — ask again next time
  }
  if (supported) log.info("[db] replica set detected — multi-step writes now run in transactions.");
  return supported;
};

/** True while running inside runInTransaction. */
export const inTransaction = (): boolean =>
  Boolean((mongoose as any).transactionAsyncLocalStorage?.getStore()?.session);

// One company's transactions all touch the same numbering and ledger documents,
// so running them side by side only makes them collide and retry (20 invoices at
// once took 4x longer than one after another). They wait their turn instead;
// different companies still run in parallel. A second backend instance would
// still be safe: MongoDB's conflict retry covers that.
const tenantContext = new AsyncLocalStorage<string>();
const queues = new Map<string, Promise<unknown>>();

/** Set by verifyToken: the company account this request works for. */
export const runForTenant = (tenantKey: string, next: () => void): void => tenantContext.run(tenantKey, next);

const inTurn = async <T>(fn: () => Promise<T>): Promise<T> => {
  const key = tenantContext.getStore();
  if (!key) return fn(); // background jobs
  const run = (queues.get(key) || Promise.resolve()).then(fn);
  const tail = run.catch(() => undefined);
  queues.set(key, tail);
  try {
    return await run;
  } finally {
    if (queues.get(key) === tail) queues.delete(key);
  }
};

class AbortWithResult<T> extends Error {
  constructor(public readonly result: T) {
    super("transaction aborted by result");
  }
}

interface RunOptions<T> {
  /**
   * For services that report failure by returning a result (errorCode) rather
   * than throwing: when this returns true the transaction is rolled back and
   * the result is still returned to the caller.
   */
  abortIf?: (result: T) => boolean;
}

/**
 * Run `fn` as one all-or-nothing unit: every write inside it commits together
 * or none of them does (document + stock + ledger).
 *
 *  - Nested calls join the outer transaction; the outermost call decides.
 *  - A thrown error rolls everything back and is rethrown unchanged.
 *  - Without a replica set it runs `fn` directly (old behaviour) and warns once.
 */
export const runInTransaction = async <T>(fn: () => Promise<T>, options: RunOptions<T> = {}): Promise<T> => {
  if (inTransaction()) return fn();

  if (!(await transactionsSupported())) {
    if (!warned) {
      warned = true; // once per process
      log.warn("[db] MongoDB is not a replica set — multi-step writes run WITHOUT transactions.");
    }
    return fn();
  }

  let result!: T;
  try {
    await inTurn(() =>
      mongoose.connection.transaction(async () => {
        result = await fn();
        if (options.abortIf?.(result)) throw new AbortWithResult(result);
      }),
    );
    return result;
  } catch (err) {
    if (err instanceof AbortWithResult) return err.result as T;
    throw err;
  }
};

/** Wrap a service function that returns `{ errorCode }`: anything but "success" rolls back. */
export const transactional =
  <A extends unknown[], R extends { errorCode: string }>(fn: (...args: A) => Promise<R>) =>
  (...args: A): Promise<R> =>
    runInTransaction(() => fn(...args), { abortIf: (r) => r?.errorCode !== "success" });
