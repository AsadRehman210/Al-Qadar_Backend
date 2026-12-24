// One logger for the whole backend: a JSON line per event in production (easy to
// search and ship), readable text on a developer's machine. LOG_LEVEL changes
// how much is written (debug, info, warn, error, silent).
import pino from "pino";
import { format } from "util";

const production = process.env.PRODUCTION === "TRUE";

const base = pino({
  level: process.env.LOG_LEVEL || "info",
  base: undefined,
  timestamp: pino.stdTimeFunctions.isoTime,
  // Safety net: these must never reach a log, whatever object is passed in.
  redact: ["password", "token", "authorization", "*.password", "*.token", "*.authorization", "*.headers.authorization"],
  ...(production ? {} : { transport: { target: "pino-pretty", options: { translateTime: "SYS:HH:MM:ss", singleLine: true } } }),
});

type Level = "debug" | "info" | "warn" | "error";

// Takes arguments the way console.log did, so an Error passed along keeps its stack.
const write = (level: Level) => (...args: unknown[]) => {
  const err = args.find((a) => a instanceof Error);
  const text = format(...args.filter((a) => a !== err));
  if (err) base[level]({ err }, text || (err as Error).message);
  else base[level](text);
};

export const log = { debug: write("debug"), info: write("info"), warn: write("warn"), error: write("error"), raw: base };

// A connection string may carry a user name and password.
export const hidePassword = (address: string): string => address.replace(/\/\/[^@/]+@/, "//***@");
