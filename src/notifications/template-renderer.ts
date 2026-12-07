import { asRecord, asString, JsonRecord } from "../lib/json.js";

export type CommunicationChannel = "email" | "browser_push" | "sms";

export type CommunicationTheme = {
  background_color: string;
  surface_color: string;
  text_color: string;
  muted_color: string;
  accent_color: string;
  accent_text_color: string;
  border_color: string;
  font_family: string;
  content_width: number;
  border_radius: number;
};

export type CommunicationDocument = {
  version: 1;
  preheader?: string;
  theme?: Partial<CommunicationTheme>;
  blocks: JsonRecord[];
};

export type CommunicationPreview = {
  channel: CommunicationChannel;
  subject: string;
  title: string;
  text: string;
  html: string;
  character_count: number;
  sms_segment_count: number;
  warnings: string[];
};

const DEFAULT_THEME: CommunicationTheme = {
  background_color: "#f4f7fb",
  surface_color: "#ffffff",
  text_color: "#172033",
  muted_color: "#5f6b7c",
  accent_color: "#1769e0",
  accent_text_color: "#ffffff",
  border_color: "#dce3ec",
  font_family: "Arial, Helvetica, sans-serif",
  content_width: 640,
  border_radius: 18
};

function escapeHtml(value: unknown): string {
  return asString(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeColor(value: unknown, fallback: string): string {
  const candidate = asString(value).trim();
  return /^(#[0-9a-f]{3,8}|rgba?\([0-9.,%\s]+\)|hsla?\([0-9.,%\s]+\)|[a-z]{3,20})$/i.test(candidate)
    ? candidate
    : fallback;
}

function safeUrl(value: unknown): string {
  const candidate = asString(value).trim();
  if (!candidate) return "";
  if (/^(https?:|mailto:|tel:)/i.test(candidate) || candidate.startsWith("/")) return candidate;
  return "";
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
}

function renderParameter(value: string, parameters: JsonRecord): string {
  return value.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_match, path: string) => {
    let current: unknown = parameters;
    for (const part of path.split(".")) {
      const record = asRecord(current);
      if (!record || !(part in record)) return "";
      current = record[part];
    }
    if (current === null || current === undefined) return "";
    return typeof current === "string" ? current : JSON.stringify(current);
  });
}

function resolveTheme(document: CommunicationDocument): CommunicationTheme {
  const value = document.theme ?? {};
  return {
    background_color: safeColor(value.background_color, DEFAULT_THEME.background_color),
    surface_color: safeColor(value.surface_color, DEFAULT_THEME.surface_color),
    text_color: safeColor(value.text_color, DEFAULT_THEME.text_color),
    muted_color: safeColor(value.muted_color, DEFAULT_THEME.muted_color),
    accent_color: safeColor(value.accent_color, DEFAULT_THEME.accent_color),
    accent_text_color: safeColor(value.accent_text_color, DEFAULT_THEME.accent_text_color),
    border_color: safeColor(value.border_color, DEFAULT_THEME.border_color),
    font_family: asString(value.font_family, DEFAULT_THEME.font_family).replace(/[<>;]/g, "") || DEFAULT_THEME.font_family,
    content_width: clampNumber(value.content_width, DEFAULT_THEME.content_width, 320, 800),
    border_radius: clampNumber(value.border_radius, DEFAULT_THEME.border_radius, 0, 32)
  };
}

export function normalizeCommunicationDocument(value: unknown): CommunicationDocument | null {
  const record = asRecord(value);
  if (!record || !Array.isArray(record.blocks)) return null;
  return {
    version: 1,
    preheader: asString(record.preheader),
    theme: asRecord(record.theme) as Partial<CommunicationTheme> | undefined,
    blocks: record.blocks.filter((block): block is JsonRecord => Boolean(asRecord(block)))
  };
}

function blockText(block: JsonRecord, parameters: JsonRecord): string {
  return renderParameter(asString(block.text || block.body || block.heading || block.label), parameters).trim();
}

function blockEmailHtml(block: JsonRecord, theme: CommunicationTheme, parameters: JsonRecord): string {
  const type = asString(block.type, "paragraph");
  const text = blockText(block, parameters);
  const align = ["left", "center", "right"].includes(asString(block.align)) ? asString(block.align) : "left";
  if (type === "heading") {
    const level = Math.round(clampNumber(block.level, 2, 1, 3));
    const size = level === 1 ? 34 : level === 2 ? 26 : 20;
    return `<tr><td style="padding:12px 32px 8px;text-align:${align};font-family:${escapeHtml(theme.font_family)};color:${escapeHtml(theme.text_color)}"><h${level} style="margin:0;font-size:${size}px;line-height:1.25;font-weight:700">${escapeHtml(text)}</h${level}></td></tr>`;
  }
  if (type === "paragraph") {
    return `<tr><td style="padding:8px 32px;text-align:${align};font-family:${escapeHtml(theme.font_family)};color:${escapeHtml(theme.text_color)};font-size:16px;line-height:1.6">${escapeHtml(text).replace(/\n/g, "<br>")}</td></tr>`;
  }
  if (type === "button") {
    const href = safeUrl(renderParameter(asString(block.url), parameters));
    return `<tr><td style="padding:16px 32px;text-align:${align}"><a href="${escapeHtml(href || "#")}" style="display:inline-block;padding:13px 22px;border-radius:10px;background:${escapeHtml(theme.accent_color)};color:${escapeHtml(theme.accent_text_color)};font-family:${escapeHtml(theme.font_family)};font-size:16px;font-weight:700;text-decoration:none">${escapeHtml(text || "Continue")}</a></td></tr>`;
  }
  if (type === "image") {
    const src = safeUrl(renderParameter(asString(block.url || block.src), parameters));
    if (!src) return "";
    const width = Math.round(clampNumber(block.width, theme.content_width - 64, 40, theme.content_width - 32));
    return `<tr><td style="padding:12px 32px;text-align:${align}"><img src="${escapeHtml(src)}" alt="${escapeHtml(renderParameter(asString(block.alt), parameters))}" width="${width}" style="display:inline-block;width:100%;max-width:${width}px;height:auto;border:0;border-radius:${Math.min(theme.border_radius, 16)}px"></td></tr>`;
  }
  if (type === "divider") {
    return `<tr><td style="padding:16px 32px"><div style="height:1px;background:${escapeHtml(theme.border_color)};line-height:1px">&nbsp;</div></td></tr>`;
  }
  if (type === "spacer") {
    const height = Math.round(clampNumber(block.height, 24, 8, 96));
    return `<tr><td height="${height}" style="height:${height}px;line-height:${height}px;font-size:1px">&nbsp;</td></tr>`;
  }
  if (type === "callout") {
    return `<tr><td style="padding:12px 32px"><div style="padding:18px;border:1px solid ${escapeHtml(theme.border_color)};border-radius:12px;background:${escapeHtml(theme.background_color)};font-family:${escapeHtml(theme.font_family)};color:${escapeHtml(theme.text_color)};font-size:15px;line-height:1.55">${escapeHtml(text).replace(/\n/g, "<br>")}</div></td></tr>`;
  }
  return "";
}

function documentText(document: CommunicationDocument, parameters: JsonRecord): string {
  return document.blocks
    .map((block) => {
      const type = asString(block.type);
      if (type === "divider" || type === "spacer" || type === "image") return "";
      const text = blockText(block, parameters);
      const url = type === "button" ? safeUrl(renderParameter(asString(block.url), parameters)) : "";
      return url ? `${text}: ${url}` : text;
    })
    .filter(Boolean)
    .join("\n\n");
}

function smsSegments(text: string): number {
  if (!text) return 0;
  const gsm = /^[\x00-\x7F\n\r]*$/.test(text);
  const single = gsm ? 160 : 70;
  const multipart = gsm ? 153 : 67;
  return text.length <= single ? 1 : Math.ceil(text.length / multipart);
}

export function renderCommunicationDocument(input: {
  channel: CommunicationChannel;
  document: CommunicationDocument;
  parameters?: JsonRecord;
  subject?: string;
  title?: string;
  messageClass?: "transactional" | "operational" | "marketing";
}): CommunicationPreview {
  const parameters = input.parameters ?? {};
  const theme = resolveTheme(input.document);
  const text = documentText(input.document, parameters);
  const title = renderParameter(input.title || blockText(input.document.blocks.find((block) => asString(block.type) === "heading") ?? {}, parameters), parameters);
  const subject = renderParameter(input.subject || title, parameters);
  const preheader = renderParameter(asString(input.document.preheader), parameters);
  const rows = input.document.blocks.map((block) => blockEmailHtml(block, theme, parameters)).join("");
  const html = input.channel === "email" ? `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head><body style="margin:0;padding:0;background:${escapeHtml(theme.background_color)}"><div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(preheader)}</div><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%;background:${escapeHtml(theme.background_color)}"><tr><td align="center" style="padding:24px 12px"><table role="presentation" width="${theme.content_width}" cellspacing="0" cellpadding="0" border="0" style="width:100%;max-width:${theme.content_width}px;background:${escapeHtml(theme.surface_color)};border:1px solid ${escapeHtml(theme.border_color)};border-radius:${theme.border_radius}px;overflow:hidden">${rows}</table></td></tr></table></body></html>` : "";
  const warnings: string[] = [];
  if (!input.document.blocks.length) warnings.push("Add at least one content block.");
  if (input.channel === "email" && !subject) warnings.push("Email subject is empty.");
  for (const [index, block] of input.document.blocks.entries()) {
    const type = asString(block.type, "paragraph");
    if (type === "image") {
      const source = renderParameter(asString(block.url || block.src), parameters);
      if (!safeUrl(source)) warnings.push(`Image block ${index + 1} needs a supported URL.`);
      if (!renderParameter(asString(block.alt), parameters).trim()) warnings.push(`Image block ${index + 1} needs alternative text.`);
    }
    if (type === "button") {
      const destination = renderParameter(asString(block.url), parameters);
      if (!safeUrl(destination)) warnings.push(`Button block ${index + 1} needs a valid destination URL.`);
    }
  }
  if (input.channel === "email" && input.messageClass === "marketing") {
    const serialized = JSON.stringify(input.document);
    if (!serialized.includes("{{unsubscribe_url}}")) {
      warnings.push("Marketing email must include an unsubscribe link using {{unsubscribe_url}} before publication.");
    } else if (!safeUrl(asString(parameters.unsubscribe_url))) {
      warnings.push("Add a valid sample unsubscribe_url to verify the marketing email preview.");
    }
  }
  if (input.channel === "sms" && smsSegments(text) > 3) warnings.push("SMS content spans more than three message segments.");
  return {
    channel: input.channel,
    subject,
    title,
    text,
    html,
    character_count: text.length,
    sms_segment_count: input.channel === "sms" ? smsSegments(text) : 0,
    warnings
  };
}
