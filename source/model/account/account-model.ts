import mongoose, { Document, Schema, Model, model } from "mongoose";
import { AccountRole, AccountStatus } from "../../utility/helper/constants/enum";
import { auditPlugin } from "../../utility/helper/audit";

export interface INotificationSettings {
  emailAlerts?: boolean;
  alertEmail?: string | null;
  emailLanguage?: "en" | "ur" | "ar";
  lowStockAlert?: boolean;
  paymentDueAlert?: boolean;
  leaveApproval?: boolean;
  payrollReminder?: boolean;
  assetWarranty?: boolean;
  budgetOverrun?: boolean;
}

export interface IAccountModel extends Document {
  name?: string | null;
  email?: string | null;
  password?: string | null;
  phone?: string | null;
  role?: AccountRole | null;
  status?: AccountStatus | null;
  // True when a Super Admin explicitly deactivated this account. A payment
  // only re-activates an account whose access lapsed through expiry, never
  // one switched off on purpose — that needs an explicit activate.
  manuallyDeactivated?: boolean | null;
  code?: string | null;
  companyName?: string | null;
  businessCategory?: string | null;
  country?: string | null;
  city?: string | null;
  address?: string | null;
  taxNumber?: string | null;
  website?: string | null;
  // The single currency this tenant (Admin or Merchant) operates in — set
  // once at creation and treated as immutable everywhere else in the portal
  // (Job/Designation/Expense/etc. currency fields are locked to this value).
  currency?: string | null;
  /**
   * HR maker-checker (HR audit B3): when on, whoever created a payroll run
   * or special payment can't approve it or mark it paid.
   */
  hrMakerChecker?: boolean | null;
  loanInterestMethod?: "flat_total" | "flat_annual" | "reducing_balance" | null;
  // Optional tenant brand color (hex) — set only via Super Admin's Create
  // Admin form. null means "use the platform default" (#3643AB). A Merchant
  // never sets this directly; it inherits its parent Admin's value (see
  // getTenantThemeColor in account-service.ts).
  themeColor?: string | null;
  // Tenant logo relative path (e.g. uploads/logos/123-acme.png). Served from
  // /uploads. Set on Admin/Merchant create/update; shown in that portal.
  logoUrl?: string | null;
  createdBy?: mongoose.Types.ObjectId | null;
  adminId?: mongoose.Types.ObjectId | null;
  failed_attempts?: number | null;
  lock_until?: Date | null;
  last_login?: Date | null;
  // Tokens issued (authTime) before this moment are refused — set on
  // logout and on any password change, so old sessions end at once.
  sessionsValidAfter?: Date | null;
  // Meaningful only for role: merchant — when their current payment/subscription
  // period ends. See utility/helper/payment-expiry.ts for the enforcement.
  portalExpiryDate?: Date | null;
  lastPaymentDate?: Date | null;
  // One-time opening-stock Excel import for this tenant. After a successful
  // import the tenant cannot run it again until a parent unlocks it
  // (Super Admin for an Admin; parent Admin or Super Admin for a Merchant).
  openingStockImported?: boolean | null;
  openingStockImportedAt?: Date | null;
  // First-login setup (opening balances, bank, profile, VAT). Until it is
  // set, the owner only sees the Setup page and every business API answers
  // setup_required (middleware/auth.ts).
  setupCompletedAt?: Date | null;
  legalName?: string | null;
  crNumber?: string | null;
  // Settings → Financial: month (1-12) the fiscal year starts on (day 1).
  fiscalYearStartMonth?: number | null;
  // Settings → Financial: the company's time zone (IANA name). Every journal
  // is booked on the company's own calendar day, not the server's UTC day.
  timezone?: string | null;
  // Settings → Financial: books closed up to (and including) this date —
  // nothing can be posted on or before it.
  booksLockedUntil?: Date | null;
  // Settings → Notifications: which daily alerts run, and where emails go.
  notificationSettings?: INotificationSettings | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}

const accountSchema: Schema<IAccountModel> = new Schema(
  {
    name: {
      type: String,
      required: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    password: {
      type: String,
      required: true,
    },
    phone: {
      type: String,
      required: false,
    },
    role: {
      type: String,
      enum: Object.values(AccountRole),
      required: true,
    },
    status: {
      type: String,
      enum: Object.values(AccountStatus),
      default: AccountStatus.active,
    },
    manuallyDeactivated: {
      type: Boolean,
      default: false,
    },
    code: {
      type: String,
      required: false,
    },
    companyName: {
      type: String,
      required: false,
    },
    businessCategory: {
      type: String,
      required: false,
    },
    country: {
      type: String,
      required: false,
    },
    city: {
      type: String,
      required: false,
    },
    address: {
      type: String,
      required: false,
    },
    taxNumber: {
      type: String,
      required: false,
    },
    website: {
      type: String,
      required: false,
    },
    currency: {
      type: String,
      default: "SAR",
    },
    hrMakerChecker: {
      type: Boolean,
      default: false,
    },
    // Tenant loan policy: how interestPercent turns into interest.
    //  flat_total       — interestPercent of the amount, once, for the whole loan
    //  flat_annual      — interestPercent per year, on the full amount, for the tenure
    //  reducing_balance — interestPercent per year on the outstanding balance (amortised EMI)
    loanInterestMethod: {
      type: String,
      enum: ["flat_total", "flat_annual", "reducing_balance"],
      default: "flat_total",
    },
    themeColor: {
      type: String,
      default: null,
    },
    logoUrl: {
      type: String,
      default: null,
    },
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: "Account",
      default: null,
    },
    adminId: {
      type: Schema.Types.ObjectId,
      ref: "Account",
      default: null,
    },
    failed_attempts: {
      type: Number,
      default: 0,
    },
    lock_until: {
      type: Date,
      default: null,
    },
    last_login: {
      type: Date,
      default: null,
    },
    sessionsValidAfter: {
      type: Date,
      default: null,
    },
    portalExpiryDate: {
      type: Date,
      default: null,
    },
    lastPaymentDate: {
      type: Date,
      default: null,
    },
    openingStockImported: {
      type: Boolean,
      default: false,
    },
    openingStockImportedAt: {
      type: Date,
      default: null,
    },
    setupCompletedAt: { type: Date, default: null },
    legalName: { type: String, default: null },
    crNumber: { type: String, default: null },
    fiscalYearStartMonth: { type: Number, default: 1, min: 1, max: 12 },
    timezone: { type: String, default: null },
    booksLockedUntil: { type: Date, default: null },
    notificationSettings: {
      type: new Schema(
        {
          emailAlerts: { type: Boolean, default: false },
          alertEmail: { type: String, default: null },
          emailLanguage: { type: String, enum: ["en", "ur", "ar"], default: "en" },
          lowStockAlert: { type: Boolean, default: true },
          paymentDueAlert: { type: Boolean, default: true },
          leaveApproval: { type: Boolean, default: true },
          payrollReminder: { type: Boolean, default: true },
          assetWarranty: { type: Boolean, default: true },
          budgetOverrun: { type: Boolean, default: true },
        },
        { _id: false }
      ),
      default: null,
    },
  },
  {
    timestamps: true,
    collection: "account",
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

// Defense in depth: there must only ever be exactly one Super Admin account.
// No route exists to create one via the API (it's seeded once), but this
// guard makes it impossible even if a future code path forgets to check.
accountSchema.pre("save", async function () {
  if (this.isNew && this.role === AccountRole.super_admin) {
    const existing = await AccountModel.findOne({ role: AccountRole.super_admin });
    if (existing) {
      throw new Error("A Super Admin account already exists.");
    }
  }
});

// Serves admin-service.ts's getAll (role-only, no adminId narrowing) and
// merchant-service.ts's getAll when unnarrowed (Super Admin, no ?adminId=) —
// both sorted _id:-1.
accountSchema.index({ role: 1, _id: -1 });
// Serves merchant-service.ts's getAll when narrowed to one Admin's own
// merchants (role:'merchant', adminId set), sorted _id:-1.
accountSchema.index({ role: 1, adminId: 1, _id: -1 });

accountSchema.plugin(auditPlugin);

export const AccountModel: Model<IAccountModel> = model<IAccountModel>(
  "Account",
  accountSchema
);
