import { asRecord, asString, type JsonRecord } from "../lib/json.js";
import { directusJson, type DirectusItemResponse, type DirectusListResponse } from "../lib/directus.js";
import { config } from "../config.js";
import { normalizeBrowserPushDeviceTarget } from "./browser-push-routing.js";
import { setBrowserPushSubscriptionRouting } from "./directus.js";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const pageSize = 30;
const batchSize = 100;
const fields = "id,user_email,status,permission,user_agent,capabilities_json,last_seen_at,endpoint_hash,routine_notifications_enabled,is_preferred,browser_push_device_target";

function normalizedEmail(value: unknown): string {
  return asString(value).trim().toLowerCase();
}

function verifiedAccountEmail(value: string): string {
  const email = normalizedEmail(value);
  if (email.length > 254 || !/^[^@\s]+@[^@\s]+$/.test(email)) {
    throw new Error("Invalid account device scope.");
  }
  return email;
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
  const email = verifiedAccountEmail(emailValue);
  if (cursor && !uuid.test(cursor)) throw new Error("Invalid account device scope.");
  const devices: JsonRecord[] = [];
  let after = cursor;
  let nextCursor: string | null = null;
  // Historical email casing varies. The final equality check is an access check.
  for (let batch = 0; batch < 5; batch++) {
    const params = new URLSearchParams({ fields, sort: "id", limit: String(batchSize) });
    params.set("filter[user_email][_icontains]", email);
    params.set("filter[status][_nin]", "superseded,revoked");
    if (after) params.set("filter[id][_gt]", after);
    const response = await get<DirectusListResponse<JsonRecord>>(
      `/items/${encodeURIComponent(config.notificationBrowserSubscriptionCollection)}?${params}`,
    );
    const rows = response.data ?? [];
    for (const record of rows) {
      const id = asString(record.id);
      if (!uuid.test(id) || (after && id <= after)) throw new Error("Device pagination did not advance.");
      if (normalizedEmail(record.user_email) === email && record.status !== "superseded" && record.status !== "revoked") {
        if (devices.length === pageSize) return { devices, next_cursor: after };
        devices.push({
          id,
          browser: browserLabel(asString(record.user_agent)),
          site: siteName(record),
          status: record.status === "active" && record.permission === "granted" ? "active" : "inactive",
          last_seen_at: asString(record.last_seen_at) || null,
          favorite: record.is_preferred === true,
          routing_target: normalizeBrowserPushDeviceTarget(record.browser_push_device_target),
          routing_eligible: record.status === "active" && record.permission === "granted"
            && Boolean(record.endpoint_hash) && record.routine_notifications_enabled !== false,
        });
      }
      after = id;
    }
    if (rows.length < batchSize) break;
    if (batch === 4) nextCursor = after;
  }
  return { devices, next_cursor: nextCursor };
}

export async function removeAccountNotificationDevice(
  emailValue: string,
  deviceId: string,
  request = directusJson,
): Promise<JsonRecord> {
  const email = verifiedAccountEmail(emailValue);
  if (!uuid.test(deviceId)) throw new Error("Invalid account device scope.");
  const collection = `/items/${encodeURIComponent(config.notificationBrowserSubscriptionCollection)}`;
  const params = new URLSearchParams({
    fields: "id,user_email,status",
    "filter[id][_eq]": deviceId,
    limit: "1",
  });
  const result = await request<DirectusListResponse<JsonRecord>>(`${collection}?${params}`);
  const record = result.data?.[0];
  if (!record || record.id !== deviceId || normalizedEmail(record.user_email) !== email || record.status === "superseded") {
    throw new Error("Notification device is unavailable.");
  }
  if (record.status === "revoked") return { removed: true };

  // The database checks the current owner again before committing the status change.
  const updated = await request<DirectusItemResponse<JsonRecord>>(
    `${collection}/${deviceId}?fields=id,user_email,status,metadata_json`,
    { method: "PATCH", body: { status: "revoked", metadata_json: { account_removal_email: email } } },
  );
  if (updated.data?.id !== deviceId || normalizedEmail(updated.data.user_email) !== email
      || updated.data.status !== "revoked" || !asRecord(updated.data.metadata_json)?.account_removed_at) {
    throw new Error("Notification device removal could not be confirmed.");
  }
  return { removed: true };
}

export async function setAccountNotificationRouting(
  emailValue: string,
  mode: string,
  favoriteDeviceId: string,
  save = setBrowserPushSubscriptionRouting,
): Promise<JsonRecord> {
  const email = verifiedAccountEmail(emailValue);
  if ((mode !== "all_devices" && mode !== "favorite_device")
      || (mode === "favorite_device" ? !uuid.test(favoriteDeviceId) : Boolean(favoriteDeviceId))) {
    throw new Error("Invalid account device routing.");
  }
  const result = await save({ user_email: email, browser_push_device_target: mode }, {
    accountOwner: true,
    favoriteDeviceId: favoriteDeviceId || undefined,
  });
  return {
    routing_target: result.browser_push_device_target,
    favorite_device_id: favoriteDeviceId || null,
  };
}
