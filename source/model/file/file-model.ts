import mongoose, { Document, Model, model, Schema } from "mongoose";
import { auditPlugin } from "../../utility/helper/audit";

/** A private file (employee document, receipt, loan paper). Never served publicly. */
export interface IFileModel extends Document {
  name: string;
  storedName: string;
  mime: string;
  size: number;
  adminId?: mongoose.Types.ObjectId | null;
  merchantId?: mongoose.Types.ObjectId | null;
  createdBy?: mongoose.Types.ObjectId | null;
}

const fileSchema = new Schema<IFileModel>(
  {
    name: { type: String, required: true },
    storedName: { type: String, required: true },
    mime: { type: String, required: true },
    size: { type: Number, required: true },
    adminId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    merchantId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: "Account", default: null },
  },
  { timestamps: true, collection: "file" }
);

fileSchema.plugin(auditPlugin);

export const FileModel: Model<IFileModel> = model<IFileModel>("File", fileSchema);
