import assert from "node:assert/strict";
import { Client, Reply } from "./api";

// What must never reach a user: a crash dressed up as a reply.
export const INTERNAL = /unexpected|something went wrong|cast to|is not a function|cannot read|regular expression|MongoServerError|E11000|validation failed/i;

export const assertHandled = (reply: Reply, what: string): void => {
  // Only `message` is shown to people.
  const text = String(reply.message);
  assert.doesNotMatch(text, INTERNAL, `${what} → ${text}`);
};

// The server must say no, in words a user can act on.
export const no = async (who: Client, method: string, path: string, body?: unknown): Promise<string> => {
  const what = `${method} ${path} ${JSON.stringify(body ?? {}).slice(0, 200)}`;
  const reply = await who.send(method, path, body);
  assert.equal(reply.success, false, `accepted: ${what}`);
  assertHandled(reply, what);
  return String(reply.message);
};

export const BAD_ID = "000000000000000000000000";
