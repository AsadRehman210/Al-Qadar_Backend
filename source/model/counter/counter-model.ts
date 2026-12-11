import { Schema, Model, model, Document } from "mongoose";

// One sequence per tenant + document type ("EMP", "LV", "PR", ...). Advanced
// with an atomic $inc, so two simultaneous creates can never get the same
// number (the old countDocuments()+1 could, and could also reuse a number
// after a delete).
export interface ICounterModel extends Document {
  key: string;
  seq: number;
}

const counterSchema = new Schema<ICounterModel>(
  {
    key: { type: String, required: true, unique: true },
    seq: { type: Number, default: 0 },
  },
  { timestamps: true, collection: "counter" }
);

export const CounterModel: Model<ICounterModel> = model<ICounterModel>("Counter", counterSchema);
