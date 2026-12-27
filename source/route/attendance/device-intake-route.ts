import express, { Request, Response, Router } from "express";
import rateLimit from "express-rate-limit";
import { createHash } from "crypto";
import { AttendanceDeviceModel } from "../../model/attendance/attendance-device-model";
import { Device, readJson, readZkLines, takePunches } from "../../service/attendance/attendance-device-intake";
import { log } from "../../utility/helper/logger";

// The addresses machines talk to. No login token: a ZKTeco-style machine can
// only give its serial number, the others give the key made for them.

const limiter = rateLimit({
  windowMs: 60 * 1000,
  limit: process.env.PRODUCTION === "TRUE" ? 600 : 100000,
  standardHeaders: true,
  legacyHeaders: false,
});

const fromAllowedAddress = (req: Request, device: Device): boolean =>
  !device.allowedIp || String(req.ip || "").replace(/^::ffff:/, "") === device.allowedIp;

const seen = async (device: Device): Promise<void> => {
  if (device.lastSeenAt && Date.now() - device.lastSeenAt.getTime() < 60000) return;
  await AttendanceDeviceModel.updateOne({ _id: device._id }, { $set: { lastSeenAt: new Date() } });
};

const text = (res: Response, body: string, status = 200) => res.status(status).type("text/plain").send(body);

/** An unregistered machine gets an error, so it keeps its records and tries again. */
const zk = (handle: (req: Request, res: Response, device: Device) => unknown) => async (req: Request, res: Response) => {
  try {
    const serialNumber = String(req.query.SN || "");
    const device = serialNumber
      ? await AttendanceDeviceModel.findOne({ serialNumber, connection: "zkteco", isActive: true, isDeleted: false }).lean()
      : null;
    if (!device || !fromAllowedAddress(req, device)) return text(res, "ERROR: device is not registered", 403);
    await seen(device);
    return await handle(req, res, device);
  } catch (err) {
    log.error("[device] zkteco request failed", err);
    return text(res, "ERROR", 500);
  }
};

export const zktecoRoute = Router();
zktecoRoute.use(limiter, express.text({ type: () => true, limit: "1mb" }));
zktecoRoute
  .get(
    ["/cdata", "/cdata.aspx"],
    zk((req, res) =>
      text(
        res,
        [
          `GET OPTION FROM: ${String(req.query.SN)}`,
          "ATTLOGStamp=None",
          "OPERLOGStamp=9999",
          "ATTPHOTOStamp=None",
          "ErrorDelay=30",
          "Delay=10",
          "TransTimes=00:00;14:05",
          "TransInterval=1",
          "TransFlag=TransData AttLog",
          "Realtime=1",
          "Encrypt=None",
        ].join("\n")
      )
    )
  )
  .post(
    ["/cdata", "/cdata.aspx"],
    zk(async (req, res, device) => {
      // Only attendance is kept; the machine's other tables are acknowledged.
      if (String(req.query.table || "").toUpperCase() !== "ATTLOG") return text(res, "OK");
      const punches = readZkLines(typeof req.body === "string" ? req.body : "");
      if (punches.length) await takePunches(device, punches);
      return text(res, `OK: ${punches.length}`);
    })
  )
  .get(["/getrequest", "/getrequest.aspx"], zk((_req, res) => text(res, "OK")))
  .post(["/devicecmd", "/devicecmd.aspx"], zk((_req, res) => text(res, "OK")));

export const punchPushRoute = Router();
punchPushRoute.post("/punches", limiter, async (req: Request, res: Response) => {
  try {
    const key = String(req.headers["x-device-key"] || req.query.key || "");
    const device = key
      ? await AttendanceDeviceModel.findOne({ keyHash: createHash("sha256").update(key).digest("hex"), connection: "http", isActive: true, isDeleted: false }).lean()
      : null;
    if (!device || !fromAllowedAddress(req, device)) return res.status(403).json({ success: false, message: "Unknown device key." });
    await seen(device);
    const { punches, bad } = readJson(device, req.body);
    if (!punches.length) {
      return res.status(400).json({
        success: false,
        message: `No punch could be read. Expected "${device.codeField}" and "${device.timeField}" (YYYY-MM-DD HH:mm, local time).`,
      });
    }
    return res.json({ success: true, ...(await takePunches(device, punches)), unreadable: bad });
  } catch (err) {
    log.error("[device] punch push failed", err);
    return res.status(500).json({ success: false, message: "The punches could not be saved. Send them again." });
  }
});
