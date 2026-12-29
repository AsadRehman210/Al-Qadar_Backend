import { randomBytes } from "crypto";
import { FileModel } from "../../model/file/file-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { ExpenseModel } from "../../model/expense/expense-model";
import { LoanModel } from "../../model/loan/loan-model";
import { Messages } from "../../utility/helper/constants/message";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { sniffFile, writeFile } from "../../utility/helper/file-store";

const invalid = (message: string): never => {
  throw new Error(`VALIDATION: ${message}`);
};

const create = async (upload: { originalname: string; buffer: Buffer; size: number }, scope: TenantScope, createdBy: string) => {
  const type = sniffFile(upload.buffer) || invalid(Messages.MSG_INVALID_FILE);
  // Browsers send the name as latin1 bytes.
  const name = Buffer.from(upload.originalname, "latin1").toString("utf8").replace(/[\\/\r\n"]/g, "_").slice(-120);
  const storedName = `${Date.now()}-${randomBytes(12).toString("hex")}${type.ext}`;
  writeFile(storedName, upload.buffer);
  const file = await FileModel.create({ name, storedName, mime: type.mime, size: upload.size, ...scope, createdBy });
  return { id: String(file._id), url: `/file/${file._id}`, name, mime: type.mime, size: upload.size };
};

/** Which records point at a file, and whose they are. */
const referencesTo = async (id: string) => {
  const url = `/file/${id}`;
  const notDeleted = { isDeleted: { $ne: true } };
  const [employees, expenses, loans] = await Promise.all([
    EmployeeModel.find({
      ...notDeleted,
      $or: [{ image: url }, { "documents.resume.url": url }, { "documents.id_proof.url": url }, { "documents.certificate_documents.url": url }],
    }).select("_id").lean(),
    ExpenseModel.find({ ...notDeleted, receiptUrl: url }).select("employeeId").lean(),
    LoanModel.find({ ...notDeleted, "documents.url": url }).select("employeeId").lean(),
  ]);
  return [
    ...employees.map((e) => ({ permission: "employee.view", employeeId: String(e._id) })),
    ...expenses.map((e) => ({ permission: "expense.view", employeeId: String(e.employeeId) })),
    ...loans.map((l) => ({ permission: "loan.view", employeeId: String(l.employeeId) })),
  ];
};

export { create, referencesTo };
