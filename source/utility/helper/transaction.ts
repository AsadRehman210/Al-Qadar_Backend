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
  if (supported) console.log("[db] replica set detected — multi-step writes now run in transactions.");
  return supported;
};

/** True while running inside runInTransaction. */
export const inTransaction = (): boolean =>
  Boolean((mongoose as any).transactionAsyncLocalStorage?.getStore()?.session);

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
      console.warn("[db] MongoDB is not a replica set — multi-step writes run WITHOUT transactions.");
    }
    return fn();
  }

  let result!: T;
  try {
    await mongoose.connection.transaction(async () => {
      result = await fn();
      if (options.abortIf?.(result)) throw new AbortWithResult(result);
    });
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
