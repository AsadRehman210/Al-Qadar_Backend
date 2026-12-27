// Starts the real backend on a free port against a throwaway database, so the
// tests go through routes, middleware and services exactly as the portals do.
import { spawn, ChildProcess } from "child_process";
import { randomBytes } from "crypto";
import net from "net";
import path from "path";
import bcrypt from "bcrypt";
import mongoose from "mongoose";

export const DB_ADDRESS = process.env.TEST_DB_ADDRESS || "mongodb://127.0.0.1:27017/erp_autotest";

export const SUPER_ADMIN = { email: "root@autotest.local", password: `Aa1!${randomBytes(9).toString("hex")}` };

let child: ChildProcess | null = null;
let output = "";
export let baseUrl = "";

// The database is dropped on every run, so only a name that says it is a test
// database is accepted.
const assertThrowaway = (address: string): void => {
  const name = new URL(address).pathname.slice(1);
  if (!/_autotest$/.test(name)) {
    throw new Error(`Refusing to run: TEST_DB_ADDRESS must point at a database ending in "_autotest", got "${name}".`);
  }
};

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on("error", reject);
    probe.listen(0, () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

const resetDatabase = async (): Promise<void> => {
  const connection = await mongoose.createConnection(DB_ADDRESS, { serverSelectionTimeoutMS: 5000 }).asPromise();
  await connection.dropDatabase();
  await connection.collection("account").insertOne({
    name: "Autotest Super Admin",
    email: SUPER_ADMIN.email,
    password: await bcrypt.hash(SUPER_ADMIN.password, 4),
    role: "super_admin",
    status: "active",
    code: "SA-0001",
    createdBy: null,
    adminId: null,
  });
  await connection.close();
};

export const startServer = async (): Promise<void> => {
  assertThrowaway(DB_ADDRESS);
  await resetDatabase();
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ["-r", "ts-node/register", "app.ts"], {
    cwd: path.resolve(__dirname, "../.."),
    // Values set here win over .env, so no real database, mail or key is used.
    env: {
      ...process.env,
      PORT: String(port),
      DB_ADDRESS,
      PRODUCTION: "FALSE",
      TOKEN_KEY: randomBytes(32).toString("hex"),
      TOKEN_TIME: "1h",
      SMTP_USER: "",
      SMTP_PASS: "",
      SMTP_FROM: "",
      TS_NODE_TRANSPILE_ONLY: "true",
    },
  });
  const collect = (chunk: Buffer) => (output = (output + chunk.toString()).slice(-4000));
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);

  for (let attempt = 0; attempt < 180; attempt++) {
    if (child.exitCode !== null) break;
    try {
      if ((await fetch(`${baseUrl}/ready`)).status === 200) return;
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  await stopServer();
  throw new Error(`Backend did not become ready.\n${output}`);
};

export const stopServer = async (): Promise<void> => {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((resolve) => child!.once("exit", resolve));
  child.kill();
  await exited;
};
