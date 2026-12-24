import { log } from "../utility/helper/logger";
import "./load-env";
import { Agenda } from "agenda";
import { MongoBackend } from "@agendajs/mongo-backend";
import { dbReady } from "./database";

// Lazy singleton — constructing Agenda with `db.address` at module load
// races mongoose and an unhandled MongoServerSelectionError kills nodemon.
let agenda: Agenda | null = null;

const getAgenda = (): Agenda => {
  if (!agenda) {
    throw new Error("Agenda has not been started yet — call startAgenda() first");
  }
  return agenda;
};

// Proxy so existing `import { agenda } from ...; agenda.define(...)` keeps
// working: define/every/start are forwarded once the real instance exists.
const agendaProxy = new Proxy({} as Agenda, {
  get(_target, prop, receiver) {
    if (!agenda) {
      // Allow define() before start (handlers only); anything that needs DB
      // must run after startAgenda().
      if (prop === "define") {
        return (...args: unknown[]) => {
          // Queue defines until start — store on a temp holder.
          pendingDefines.push(args as [string, ...unknown[]]);
          return undefined;
        };
      }
      if (prop === "on") {
        return (...args: unknown[]) => {
          pendingOn.push(args as [string, ...unknown[]]);
          return agendaProxy;
        };
      }
      return undefined;
    }
    const value = Reflect.get(agenda as object, prop, receiver);
    return typeof value === "function" ? value.bind(agenda) : value;
  },
});

const pendingDefines: [string, ...unknown[]][] = [];
const pendingOn: [string, ...unknown[]][] = [];

const startAgenda = async (): Promise<void> => {
  await dbReady;

  const address =
    process.env.DB_ADDRESS || "mongodb://127.0.0.1:27017/al_qadar_erp";

  agenda = new Agenda({
    backend: new MongoBackend({ address, collection: "agendaJobs" }),
    processEvery: "30 seconds",
  });

  for (const args of pendingOn) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (agenda.on as any)(...args);
  }
  pendingOn.length = 0;

  agenda.on("fail", (err: Error, job) => {
    log.error(`[agenda] job "${job.attrs.name}" failed:`, err.message);
  });
  agenda.on("error", (err: Error) => {
    log.error("[agenda] error:", err.message);
  });

  for (const args of pendingDefines) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (agenda.define as any)(...args);
  }
  pendingDefines.length = 0;

  await agenda.start();
  log.info("[agenda] started");
};

const stopAgenda = async (): Promise<void> => {
  if (!agenda) return;
  try {
    await agenda.stop();
  } catch (err: any) {
    log.error("[agenda] stop failed:", err?.message || err);
  }
};

export { agendaProxy as agenda, startAgenda, stopAgenda, getAgenda };
