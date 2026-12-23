import mongoose, { Schema, model } from "mongoose";

// Trigram index for "contains" text search (see helper/search-gram.ts).
const gramS = new Schema(
  {
    kind: { type: String, required: true },
    adminId: { type: Schema.Types.ObjectId, default: null },
    merchantId: { type: Schema.Types.ObjectId, default: null },
    refId: { type: Schema.Types.ObjectId, required: true },
    g: { type: [String], default: [] },
  },
  { collection: "search_gram", versionKey: false }
);
gramS.index({ adminId: 1, merchantId: 1, kind: 1, g: 1 });
gramS.index({ merchantId: 1, kind: 1, g: 1 });
gramS.index({ kind: 1, refId: 1 }, { unique: true });

const metaS = new Schema({ kind: { type: String, required: true, unique: true }, watermark: { type: Date, required: true } }, { collection: "search_gram_meta", versionKey: false });

export const SearchGramModel = (mongoose.models.SearchGram as mongoose.Model<any>) || model("SearchGram", gramS);
export const SearchGramMetaModel = (mongoose.models.SearchGramMeta as mongoose.Model<any>) || model("SearchGramMeta", metaS);
