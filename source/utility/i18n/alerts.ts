import { Lang, translate } from "./translate";

// Urdu and Arabic for the bell alerts and the emails. The alerts job stores
// plain English (one row serves every reader), so the text is translated when it
// is read, or when an email is written. Change an English sentence in
// tenant-alerts-service.ts and its line here has to change with it.

type Text = (m: string[]) => string;
interface Rule {
  regex: RegExp;
  ur: Text;
  ar: Text;
}

const rule = (regex: RegExp, ur: Text, ar: Text): Rule => ({ regex, ur, ar });

/** Words the job writes into a line: statuses and stand-ins for missing names. */
const WORDS: Record<string, [ur: string, ar: string]> = {
  Warehouse: ["گودام", "المستودع"],
  Invoice: ["انوائس", "فاتورة"],
  "Opening balance": ["ابتدائی بیلنس", "الرصيد الافتتاحي"],
  customer: ["گاہک", "العميل"],
  supplier: ["سپلائر", "المورد"],
  Employee: ["ملازم", "الموظف"],
  Draft: ["مسودہ", "مسودة"],
  "Pending Approval": ["منظوری باقی", "بانتظار الموافقة"],
  "Pending Manager": ["مینیجر کی منظوری باقی", "بانتظار المدير"],
  "Pending HR": ["ایچ آر کی منظوری باقی", "بانتظار الموارد البشرية"],
  Approved: ["منظور شدہ", "معتمد"],
  Processing: ["کارروائی جاری", "قيد المعالجة"],
  Paid: ["ادا شدہ", "مدفوع"],
};

const word = (value: string, lang: Lang): string => WORDS[value]?.[lang === "ur" ? 0 : 1] ?? value;
const words = (list: string, lang: Lang): string => list.split(", ").map((part) => word(part, lang)).join("، ");

// Alerts stored before the job stripped it carry the service's error prefix.
const PREFIX = /^(VALIDATION|NOTFOUND):\s*/;

const RULES: Rule[] = [
  // Titles
  rule(/^Low stock$/, () => "کم اسٹاک", () => "مخزون منخفض"),
  rule(/^Payments due$/, () => "واجب الادا ادائیگیاں", () => "مدفوعات مستحقة"),
  rule(/^Leave requests waiting$/, () => "منظوری کی منتظر چھٹیاں", () => "طلبات إجازة بانتظار الموافقة"),
  rule(/^Payroll (\d{4}-\d{2})$/, ([m]) => `تنخواہ ${m}`, ([m]) => `رواتب ${m}`),
  rule(/^Warranty \/ insurance expiring$/, () => "وارنٹی / انشورنس ختم ہو رہی ہے", () => "الضمان / التأمين على وشك الانتهاء"),
  rule(/^Budget overrun (\d{4}-\d{2})$/, ([m]) => `بجٹ سے زیادہ خرچ ${m}`, ([m]) => `تجاوز الميزانية ${m}`),
  rule(/^Depreciation not posted — ([\s\S]*)$/, ([a]) => `فرسودگی درج نہیں ہوئی — ${a}`, ([a]) => `لم يُرحَّل الإهلاك — ${a}`),

  // Messages
  rule(
    /^(\d+) item\(s\) are at or below their low-stock level\.$/,
    ([n]) => `${n} اشیاء کم اسٹاک کی حد پر یا اس سے نیچے ہیں۔`,
    ([n]) => `عدد الأصناف التي بلغت حد المخزون المنخفض أو أقل: ${n}.`
  ),
  rule(
    /^(\d+) customer invoice\(s\) and (\d+) supplier invoice\(s\) are overdue or due within (\d+) days\.$/,
    ([c, s, d]) => `${c} گاہک انوائسز اور ${s} سپلائر انوائسز کی تاریخ گزر چکی ہے یا ${d} دن کے اندر ہے۔`,
    ([c, s, d]) => `فواتير العملاء: ${c}، وفواتير الموردين: ${s}، متأخرة أو تستحق خلال ${d} أيام.`
  ),
  rule(
    /^(\d+) leave request\(s\) are waiting for approval\.$/,
    ([n]) => `${n} چھٹی کی درخواستیں منظوری کی منتظر ہیں۔`,
    ([n]) => `طلبات الإجازة بانتظار الموافقة: ${n}.`
  ),
  rule(
    /^Payroll for (\d{4}-\d{2}) is ([A-Za-z ,]+) — not paid yet\.$/,
    ([m, s]) => `${m} کی تنخواہ (${words(s, "ur")}) ابھی ادا نہیں ہوئی۔`,
    ([m, s]) => `رواتب ${m} (${words(s, "ar")}) لم تُدفع بعد.`
  ),
  rule(
    /^No payroll run has been created for (\d{4}-\d{2}) yet \((\d+) active employee\(s\)\)\.$/,
    ([m, n]) => `${m} کی تنخواہ ابھی تک نہیں بنائی گئی (فعال ملازمین: ${n})۔`,
    ([m, n]) => `لم يتم إنشاء مسير رواتب لشهر ${m} بعد (الموظفون النشطون: ${n}).`
  ),
  rule(
    /^(\d+) asset warranty\/insurance date\(s\) end within (\d+) days\.$/,
    ([n, d]) => `${n} اثاثوں کی وارنٹی/انشورنس کی تاریخیں ${d} دن کے اندر ختم ہو رہی ہیں۔`,
    ([n, d]) => `تواريخ ضمان/تأمين الأصول المنتهية خلال ${d} يومًا: ${n}.`
  ),
  rule(
    /^(\d+) expense account\(s\) are over budget this month\.$/,
    ([n]) => `${n} اخراجاتی اکاؤنٹس اس مہینے بجٹ سے زیادہ ہیں۔`,
    ([n]) => `حسابات المصروفات التي تجاوزت ميزانية هذا الشهر: ${n}.`
  ),
  rule(
    /^Automatic depreciation for (\d{4}-\d{2}) could not be posted: ([\s\S]*)$/,
    ([m, why]) => `${m} کی خودکار فرسودگی درج نہیں ہو سکی: ${translate(why.replace(PREFIX, ""), "ur")}`,
    ([m, why]) => `تعذّر ترحيل الإهلاك التلقائي لشهر ${m}: ${translate(why.replace(PREFIX, ""), "ar")}`
  ),

  // Detail lines
  rule(
    /^([\s\S]*?) — ([\s\S]*?): (-?[\d.]+) \(low at ([\d.]+)\)$/,
    ([sku, wh, qty, min]) => `${sku} — ${word(wh, "ur")}: ${qty} (کم از کم حد ${min})`,
    ([sku, wh, qty, min]) => `${sku} — ${word(wh, "ar")}: ${qty} (الحد الأدنى ${min})`
  ),
  rule(
    /^(Receive|Pay) (-?[\d,.]+) — ([\s\S]*?) \(([\s\S]*)\), (overdue since|due) (\d{4}-\d{2}-\d{2})$/,
    ([kind, amount, invoice, name, state, date]) =>
      `${kind === "Pay" ? "ادا کرنے ہیں" : "وصول کرنے ہیں"} ${amount} — ${word(invoice, "ur")} (${word(name, "ur")})، ${
        state === "due" ? `آخری تاریخ ${date}` : `${date} سے واجب الادا`
      }`,
    ([kind, amount, invoice, name, state, date]) =>
      `${kind === "Pay" ? "للدفع" : "للتحصيل"} ${amount} — ${word(invoice, "ar")} (${word(name, "ar")})، ${
        state === "due" ? `تستحق في ${date}` : `متأخرة منذ ${date}`
      }`
  ),
  rule(
    /^([\s\S]*?): (\d{4}-\d{2}-\d{2}) → (\d{4}-\d{2}-\d{2}), (Pending Manager|Pending HR)$/,
    ([who, from, to, status]) => `${word(who, "ur")}: ${from} سے ${to} تک، ${word(status, "ur")}`,
    ([who, from, to, status]) => `${word(who, "ar")}: من ${from} إلى ${to}، ${word(status, "ar")}`
  ),
  rule(
    /^([\s\S]*): (warranty|insurance) (expired|ends) (\d{4}-\d{2}-\d{2})$/,
    ([asset, what, state, date]) =>
      `${asset}: ${what === "warranty" ? "وارنٹی" : "انشورنس"} ${state === "ends" ? `${date} کو ختم ہوگی` : `${date} کو ختم ہو چکی`}`,
    ([asset, what, state, date]) =>
      `${asset}: ${what === "warranty" ? "الضمان" : "التأمين"} ${state === "ends" ? `ينتهي في ${date}` : `انتهى في ${date}`}`
  ),
  rule(
    /^([\s\S]*): (-?[\d,.]+) of (-?[\d,.]+) \(\+([\d,.]+)\)$/,
    ([account, actual, budget, over]) => `${account}: ${budget} کے بجٹ میں سے ${actual} خرچ (+${over})`,
    ([account, actual, budget, over]) => `${account}: ${actual} من ميزانية ${budget} (+${over})`
  ),
];

/** A title, message or detail line; anything unrecognised is returned as it is. */
export const translateAlert = (text: string, lang: Lang): string => {
  for (const r of RULES) {
    const match = r.regex.exec(text);
    if (match) return r[lang](match.slice(1));
  }
  return text;
};

export const translateNotification = <T extends { title: string; message: string; lines: string[] }>(item: T, lang: Lang): T => ({
  ...item,
  title: translateAlert(item.title, lang),
  message: translateAlert(item.message, lang),
  lines: item.lines.map((line) => translateAlert(line, lang)),
});

export type EmailLang = "en" | Lang;

/** The fixed wording of the two emails. */
export const EMAIL_TEXT = {
  en: {
    dailyAlerts: "daily alerts",
    more: (n: number) => `…and ${n} more in the portal.`,
    footer: "Change these alerts in Settings → Notifications.",
    subject: (company: string, n: number, date: string) => `${company}: ${n} alert(s) for ${date}`,
    otpSubject: "Your Password Reset Code",
    otpIntro: "Your password reset code is:",
    otpNote: "This code expires in 1 minute. If you did not request this, you can safely ignore this email.",
  },
  ur: {
    dailyAlerts: "روزانہ کے الرٹس",
    more: (n: number) => `…اور ${n} مزید پورٹل میں دیکھیں۔`,
    footer: "یہ الرٹس ترتیبات ← اطلاعات میں تبدیل کریں۔",
    subject: (company: string, n: number, date: string) => `${company}: ${date} کے ${n} الرٹس`,
    otpSubject: "آپ کا پاس ورڈ ری سیٹ کوڈ",
    otpIntro: "آپ کا پاس ورڈ ری سیٹ کوڈ یہ ہے:",
    otpNote: "یہ کوڈ 1 منٹ میں ختم ہو جائے گا۔ اگر آپ نے یہ درخواست نہیں کی تو اس ای میل کو نظر انداز کر دیں۔",
  },
  ar: {
    dailyAlerts: "التنبيهات اليومية",
    more: (n: number) => `…و${n} أخرى في البوابة.`,
    footer: "يمكنك تغيير هذه التنبيهات من الإعدادات ← الإشعارات.",
    subject: (company: string, n: number, date: string) => `${company}: التنبيهات (${n}) بتاريخ ${date}`,
    otpSubject: "رمز إعادة تعيين كلمة المرور",
    otpIntro: "رمز إعادة تعيين كلمة المرور الخاص بك:",
    otpNote: "تنتهي صلاحية هذا الرمز خلال دقيقة واحدة. إذا لم تطلب ذلك، يمكنك تجاهل هذه الرسالة.",
  },
} as const;

/** Right-to-left wrapper for the Urdu and Arabic mail bodies. */
export const mailBody = (html: string, lang: EmailLang): string =>
  lang === "en" ? html : `<div dir="rtl" lang="${lang}" style="text-align:right">${html}</div>`;
