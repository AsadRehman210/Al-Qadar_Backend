import { log, hidePassword } from "../utility/helper/logger";
import "./load-env";
import mongoose, { Connection } from "mongoose";

const dbAddress = process.env.DB_ADDRESS || "mongodb://127.0.0.1:27017/al_qadar_erp";

let resolveReady: () => void;
export const dbReady: Promise<void> = new Promise((resolve) => {
  resolveReady = resolve;
});

const connectWithRetry = async (attempt = 1): Promise<void> => {
  try {
    if (mongoose.connection.readyState === 1) {
      resolveReady();
      return;
    }
    await mongoose.connect(dbAddress, {
      // Also the longest a request waits for a database that is down (the retry loop
      // below covers start-up), so it fails in seconds, not half a minute.
      serverSelectionTimeoutMS: 8000,
    });
    log.info(`Connected to database ${hidePassword(dbAddress)}`);
    resolveReady();
  } catch (error: any) {
    log.error(`[db] connect failed (attempt ${attempt}):`, error?.message || error);
    const delayMs = Math.min(30000, 2000 * attempt);
    setTimeout(() => {
      void connectWithRetry(attempt + 1);
    }, delayMs);
  }
};

void connectWithRetry();

const db: Connection = mongoose.connection;

db.on("error", (error) => log.info("[db] error:", error?.message || error));
db.on("disconnected", () => log.info("[db] disconnected — mongoose will retry"));
db.once("open", () => resolveReady());
