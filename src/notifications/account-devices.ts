import { asRecord, asString, type JsonRecord } from "../lib/json.js";
import { directusJson, type DirectusListResponse } from "../lib/directus.js";
import { config } from "../config.js";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const pageSize = 30;
const batchSize = 100;
const fields = "id,user_email,status,permission,user_agent,capabilities_json,last_seen_at";

function normalizedEmail(value: unknown): string {
  return asString(value).trim().toLowerCase();
}

function browserLabel(userAgent: string): string {
  const browser = /Edg(?:A|iOS)?\//.test(userAgent) ? "Edge"
    : /Firefox\/|FxiOS\//.test(userAgent) ? "Firefox"
    : /Chrome\/|CriOS\//.test(userAgent) ? "Chrome"
    : /Safari\//.test(userAgent) ? "Safari" : "Browser";
  const platform = /iPhone/.test(userAgent) ? "iPhone"
    : /iPad/.test(userAgent) ? "iPad"
    : /Android/.test(userAgent) ? "Android"
    : /Windows/.test(userAgent) ? "Windows"
    : /Macintosh/.test(userAgent) ? "macOS"
    : /Linux/.test(userAgent) ? "Linux" : "";
  return platform ? `${browser} on ${platform}` : browser;
}

function siteName(record: JsonRecord): string | null {
  try {
    const origin = new URL(asString(asRecord(record.capabilities_json)?.origin));
    if (origin.protocol === "https:" && origin.hostname.endsWith(".suncoast.systems")) {
      return origin.hostname;
    }
  } catch {
    // Older devices may have no stored origin.
  }
  return null;
}

export async function listAccountNotificationDevices(
  emailValue: string,
  cursor = "",
  get = directusJson,
): Promise<JsonRecord> {
  const email = normalizedEmail(emailValue);
  if (email.length > 254 || !/^[^@\s]+@[^@\s]+$/.test(email) || (cursor && !uuid.test(cursor))) {
    throw new Error("Invalid account device scope.");
  }
  const devices: JsonRecord[] = [];
  let after = cursor;
  let nextCursor: string | null = null;
  // Historical email casing varies. The final equality check is an access check.
  for (let batch = 0; batch < 5; batch++) {
    const params = new URLSearchParams({ fields, sort: "id", limit: String(batchSize) });
    params.set("filter[user_email][_icontains]", email);
    params.set("filter[status][_neq]", "superseded");
    if (after) params.set("filter[id][_gt]", after);
    const response = await get<DirectusListResponse<JsonRecord>>(
      `/items/${encodeURIComponent(config.notificationBrowserSubscriptionCollection)}?${params}`,
    );
    const rows = response.data ?? [];
    for (const record of rows) {
      const id = asString(record.id);
      if (!uuid.test(id) || (after && id <= after)) throw new Error("Device pagination did not advance.");
      if (normalizedEmail(record.user_email) === email && record.status !== "superseded") {
        if (devices.length === pageSize) return { devices, next_cursor: after };
        devices.push({
          browser: browserLabel(asString(record.user_agent)),
          site: siteName(record),
          status: record.status === "active" && record.permission === "granted" ? "active" : "inactive",
          last_seen_at: asString(record.last_seen_at) || null,
        });
      }
      after = id;
    }
    if (rows.length < batchSize) break;
    if (batch === 4) nextCursor = after;
  }
  return { devices, next_cursor: nextCursor };
}
