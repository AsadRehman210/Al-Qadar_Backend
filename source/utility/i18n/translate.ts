import { Request, Response, NextFunction } from "express";
import { DICTIONARY } from "./dictionary";

// Services keep writing plain English. The portals send `X-Lang: ar|ur` and the
// finished response is translated here, in one place, on its way out.
export type Lang = "ar" | "ur";

const COLUMN: Record<Lang, 1 | 2> = { ur: 1, ar: 2 };

const exact = new Map<string, readonly [string, string, string]>();
const exactAnyCase = new Map<string, readonly [string, string, string]>();
const templates: { regex: RegExp; order: number[]; weight: number; row: readonly [string, string, string] }[] = [];

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

for (const row of DICTIONARY) {
  const english = row[0];
  if (!/\{\d\}/.test(english)) {
    exact.set(english, row);
    exactAnyCase.set(english.toLowerCase(), row);
    continue;
  }
  const order: number[] = [];
  const pattern = english
    .split(/(\{\d\})/)
    .map((part) => {
      const hole = /^\{(\d)\}$/.exec(part);
      if (!hole) return escape(part);
      order.push(Number(hole[1]));
      return "([\\s\\S]*?)";
    })
    .join("");
  templates.push({ regex: new RegExp(`^${pattern}$`), order, weight: english.replace(/\{\d\}/g, "").length, row });
}
// The template with the most fixed text wins ("... at most {1} characters." before "... at most {1}.").
templates.sort((a, b) => b.weight - a.weight);

const MAX_LENGTH = 2000;

const lookup = (text: string, column: 1 | 2, depth: number): string | null => {
  const direct = exact.get(text);
  if (direct) return direct[column];
  for (const template of templates) {
    const match = template.regex.exec(text);
    if (!match) continue;
    const values: string[] = [];
    template.order.forEach((hole, i) => (values[hole] = fill(match[i + 1], column, depth + 1)));
    return template.row[column].replace(/\{(\d)\}/g, (_all, hole) => values[Number(hole)] ?? "");
  }
  return null;
};

// A value inside a message: often a field label ("Purchase date"), sometimes a
// whole message of its own, otherwise data (a name, a number) left as it is.
const fill = (value: string, column: 1 | 2, depth: number): string => {
  const known = exactAnyCase.get(value.toLowerCase());
  if (known) return known[column];
  // A list of field names ("Required fields missing: Name, Date.").
  const parts = value.split(", ");
  if (parts.length > 1 && parts.every((part) => exactAnyCase.has(part.toLowerCase()))) {
    return parts.map((part) => exactAnyCase.get(part.toLowerCase())![column]).join("، ");
  }
  return (depth < 3 && lookup(value, column, depth)) || value;
};

export const translate = (text: string, lang: Lang): string => {
  if (!text || text.length > MAX_LENGTH) return text;
  const column = COLUMN[lang];
  const direct = exact.get(text);
  if (direct) return direct[column];
  // Several messages joined into one (import rows list every problem of a row).
  // Checked before the templates, or "{0} is required." would swallow the lot.
  const sentences = text.split(/(?<=\.)\s+/);
  const each = sentences.length > 1 ? sentences.map((sentence) => lookup(sentence, column, 0)) : [];
  if (each.length && each.every(Boolean)) return each.join(" ");
  const whole = lookup(text, column, 0);
  if (whole) return whole;
  return each.length ? sentences.map((sentence, i) => each[i] ?? sentence).join(" ") : text;
};

const translateBody = (body: any, lang: Lang) => {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const out = { ...body };
  if (typeof out.message === "string") {
    const message = translate(out.message, lang);
    if (message !== out.message) {
      // The portals recognise some cases by their English text.
      out.message_en = out.message;
      out.message = message;
    }
  }
  if (typeof out.error_message === "string") out.error_message = translate(out.error_message, lang);
  if (Array.isArray(out.result?.errors)) {
    out.result = {
      ...out.result,
      errors: out.result.errors.map((item: any) =>
        typeof item?.message === "string" ? { ...item, message: translate(item.message, lang) } : item
      ),
    };
  }
  return out;
};

/** The portal's language, or null for English (and for callers that don't say). */
export const requestLang = (req: Request): Lang | null => {
  const lang = String(req.headers["x-lang"] || "").slice(0, 2).toLowerCase();
  return lang === "ar" || lang === "ur" ? lang : null;
};

export const translateResponses = (req: Request, res: Response, next: NextFunction) => {
  const lang = requestLang(req);
  if (lang) {
    const json = res.json.bind(res);
    res.json = (body?: any) => json(translateBody(body, lang));
  }
  next();
};
