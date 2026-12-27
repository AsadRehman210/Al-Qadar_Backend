import { createHash, randomBytes } from "crypto";
import mongoose from "mongoose";
import { AccountModel } from "../../model/account/account-model";
import { AttendanceDeviceModel, DEVICE_CONNECTIONS, DeviceConnection, UnmatchedPunchModel } from "../../model/attendance/attendance-device-model";
import { AccountRole } from "../../utility/helper/constants/enum";
import { RequestUser } from "../../utility/helper/tenant-scope";
import { invalid, notFound } from "../../utility/helper/input-guard";
import { takePunches } from "./attendance-device-intake";

const newKey = () => {
  const key = randomBytes(24).toString("hex");
  return { key, keyHash: createHash("sha256").update(key).digest("hex") };
};

/** Which machines a person sees. */
const visibleTo = (user: RequestUser): Record<string, unknown> => {
  if (user.role === AccountRole.merchant) return { merchantId: user.id };
  if (user.role === AccountRole.admin) return { adminId: user.id };
  return {};
};

// The Super Admin sets up any machine; an Admin only those of their merchants.
const mayConfigure = (user: RequestUser, device: { adminId?: unknown; merchantId?: unknown }): boolean => {
  if (user.role === AccountRole.super_admin) return true;
  return user.role === AccountRole.admin && Boolean(device.merchantId) && String(device.adminId) === String(user.id);
};

const ownerFor = async (user: RequestUser, data: Record<string, unknown>) => {
  const merchantId = String(data.merchantId || "");
  const adminId = user.role === AccountRole.admin ? String(user.id) : String(data.adminId || "");
  if (merchantId) {
    const merchant = mongoose.isValidObjectId(merchantId)
      ? await AccountModel.findOne({ _id: merchantId, role: AccountRole.merchant }).select("adminId").lean()
      : null;
    if (!merchant || (user.role === AccountRole.admin && String(merchant.adminId) !== adminId)) invalid("Choose the company this machine belongs to.");
    return { adminId: merchant!.adminId || null, merchantId };
  }
  if (user.role !== AccountRole.super_admin) invalid("Choose the company this machine belongs to.");
  const admin = mongoose.isValidObjectId(adminId) ? await AccountModel.exists({ _id: adminId, role: AccountRole.admin }) : null;
  if (!admin) invalid("Choose the company this machine belongs to.");
  return { adminId, merchantId: null };
};

const clean = async (data: Record<string, unknown>, id?: string) => {
  const textOf = (field: string, max: number) => String(data[field] ?? "").trim().slice(0, max);
  const name = textOf("name", 100);
  if (!name) invalid("Give the machine a name.");
  const connection = String(data.connection || "") as DeviceConnection;
  if (!DEVICE_CONNECTIONS.includes(connection)) invalid("Choose how the machine connects.");
  const serialNumber = connection === "zkteco" ? textOf("serialNumber", 60) : "";
  if (connection === "zkteco") {
    if (!/^[\w-]{4,60}$/.test(serialNumber)) invalid("Enter the serial number printed on the machine.");
    const taken = await AttendanceDeviceModel.exists({ serialNumber, isDeleted: false, ...(id ? { _id: { $ne: id } } : {}) });
    if (taken) invalid("A machine with this serial number is already registered.");
  }
  const field = (key: string, fallback: string) => {
    const value = textOf(key, 60) || fallback;
    if (!/^[\w-]+(\.[\w-]+)*$/.test(value)) invalid("A field name may only use letters, numbers, dot, dash and underscore.");
    return value;
  };
  const allowedIp = textOf("allowedIp", 45);
  if (allowedIp && !/^[0-9a-fA-F.:]{3,45}$/.test(allowedIp)) invalid("The network address is not valid.");
  return {
    name,
    brand: textOf("brand", 60),
    deviceModel: textOf("deviceModel", 60),
    connection,
    serialNumber: serialNumber || null,
    codeField: field("codeField", "code"),
    timeField: field("timeField", "time"),
    allowedIp: allowedIp || null,
    isActive: data.isActive !== false,
  };
};

const getAll = async (user: RequestUser) => {
  const devices = await AttendanceDeviceModel.find({ ...visibleTo(user), isDeleted: false }).select("-keyHash").sort({ createdAt: -1 }).lean();
  const ids = devices.flatMap((d) => [d.adminId, d.merchantId]).filter(Boolean);
  const accounts = await AccountModel.find({ _id: { $in: ids.map(String) } }).select("name companyName").lean();
  const nameOf = new Map(accounts.map((a) => [String(a._id), a.companyName || a.name || ""]));
  const waiting = await UnmatchedPunchModel.aggregate([
    { $match: { deviceId: { $in: devices.map((d) => d._id) } } },
    { $group: { _id: "$deviceId", count: { $sum: 1 } } },
  ]);
  const unmatchedOf = new Map(waiting.map((w) => [String(w._id), w.count]));
  return devices.map(({ _id, createdBy, isDeleted, ...device }) => ({
    ...device,
    id: String(_id),
    ownerName: nameOf.get(String(device.merchantId || device.adminId)) || "",
    unmatched: unmatchedOf.get(String(_id)) || 0,
    canEdit: mayConfigure(user, device),
  }));
};

const own = async (user: RequestUser, id: string) => {
  const device = mongoose.isValidObjectId(id)
    ? await AttendanceDeviceModel.findOne({ _id: id, ...visibleTo(user), isDeleted: false }).lean()
    : null;
  if (!device) notFound("Machine not found.");
  return device!;
};

const configurable = async (user: RequestUser, id: string) => {
  const device = await own(user, id);
  if (!mayConfigure(user, device)) invalid("This machine is set up by the Super Admin.");
  return device;
};

/** The key is returned once, here; only its fingerprint is stored. */
const create = async (user: RequestUser, data: Record<string, unknown>) => {
  const owner = await ownerFor(user, data);
  const fields = await clean(data);
  const secret = fields.connection === "http" ? newKey() : null;
  const device = await AttendanceDeviceModel.create({ ...fields, ...owner, keyHash: secret?.keyHash || null, createdBy: user.id });
  return { id: String(device._id), key: secret?.key || null };
};

const update = async (user: RequestUser, id: string, data: Record<string, unknown>) => {
  const device = await configurable(user, id);
  const fields = await clean(data, id);
  // Changing to the key way needs a key; changing away drops it.
  const secret = fields.connection === "http" && !device.keyHash ? newKey() : null;
  const keyHash = fields.connection === "http" ? secret?.keyHash || device.keyHash : null;
  await AttendanceDeviceModel.updateOne({ _id: id }, { $set: { ...fields, keyHash } });
  return { id, key: secret?.key || null };
};

const renewKey = async (user: RequestUser, id: string) => {
  const device = await configurable(user, id);
  if (device.connection !== "http") invalid("This machine does not use a key.");
  const secret = newKey();
  await AttendanceDeviceModel.updateOne({ _id: id }, { $set: { keyHash: secret.keyHash } });
  return { id, key: secret.key };
};

const remove = async (user: RequestUser, id: string) => {
  await configurable(user, id);
  await AttendanceDeviceModel.updateOne({ _id: id }, { $set: { isDeleted: true, isActive: false, keyHash: null } });
  await UnmatchedPunchModel.deleteMany({ deviceId: id });
  return { id };
};

const getUnmatched = async (user: RequestUser, id: string) => {
  const device = await own(user, id);
  const groups = await UnmatchedPunchModel.aggregate([
    { $match: { deviceId: device._id } },
    { $group: { _id: "$code", punches: { $sum: 1 }, first: { $min: "$date" }, last: { $max: "$date" } } },
    { $sort: { _id: 1 } },
  ]);
  return groups.map((g) => ({ code: g._id, punches: g.punches, first: g.first, last: g.last }));
};

/** After the IDs have been put on the employees. */
const retryUnmatched = async (user: RequestUser, id: string) => {
  const device = await own(user, id);
  const waiting = await UnmatchedPunchModel.find({ deviceId: device._id }).lean();
  await UnmatchedPunchModel.deleteMany({ _id: { $in: waiting.map((w) => w._id) } });
  return takePunches(device, waiting.map((w) => ({ code: w.code, date: w.date, time: w.time })));
};

export { getAll, create, update, renewKey, remove, getUnmatched, retryUnmatched };
