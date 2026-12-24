import { createHash } from "node:crypto";
import { z } from "zod";
import { directusJson, type DirectusListResponse } from "../lib/directus.js";
import { publishJson, runJsonConsumer } from "../lib/kafka.js";
import type { JsonRecord } from "../lib/json.js";
import { optionalVaultValue } from "../lib/vault.js";
import type { SignalResultChannel } from "./signal-result-action.js";
import { parseNotificationRequest } from "./validation.js";

const collection = "/items/platform_native_push_installations";
const identity = {
  installationId: z.uuid(),
  verified_email: z.email().max(254),
};
const enrollment = z.union([
  z.strictObject({ ...identity, firebaseId: z.string().regex(/^[A-Za-z0-9_-]{22}$/) }),
  z.strictObject({ ...identity, apnsToken: z.string().regex(/^(?:[a-f0-9]{2}){16,256}$/) }),
]);
const revoke = z.strictObject(identity);
const envelope = z.object({
  spec_version: z.literal("async.request.v1"),
  request_id: z.uuidv4(),
  client_id: z.string().regex(/^(?:google:[A-Za-z0-9_-]{1,128}|github:[0-9]{1,128})$/),
  route: z.object({ handler: z.string(), operation: z.enum(["configure", "register", "revoke"]) }),
  options: z.object({ reply_topic: z.string(), expires_at: z.iso.datetime({ offset: true }) }),
  payload: z.unknown(),
});
const settings = z.strictObject({
  projectId: z.string().regex(/^[a-z][a-z0-9-]{4,29}$/),
  senderId: z.string().regex(/^[0-9]{5,20}$/),
  appId: z.string().regex(/^1:[0-9]{5,20}:android:[a-f0-9]{10,60}$/),
  apiKey: z.string().regex(/^AIza[A-Za-z0-9_-]{25,50}$/),
  packageId: z.string(),
});

async function androidOptions(channel: SignalResultChannel) {
  const value = await optionalVaultValue(`secret/data/platform-notification-fcm-${channel}-android-options`, "value");
  if (!value) return null;
  const parsed = settings.parse(JSON.parse(value));
  const expectedPackage = channel === "preview" ? "systems.suncoast.internal.preview" : "systems.suncoast.internal";
  if (parsed.packageId !== expectedPackage) throw new Error("Android package does not match release channel.");
  return parsed;
}

type InstallationOwner = { id: string; owner_id: string; release_channel: string; provider: string };
async function existingInstallation(id: string) {
  const query = new URLSearchParams({ "filter[id][_eq]": id, fields: "id,owner_id,release_channel,provider", limit: "1" });
  const response = await directusJson<DirectusListResponse<InstallationOwner>>(`${collection}?${query}`);
  return response.data?.[0] ?? null;
}

async function changeInstallation(channel: SignalResultChannel, owner: string, payload: unknown, removing: boolean) {
  const value = (removing ? revoke : enrollment).parse(payload);
  const id = value.installationId;
  const previous = await existingInstallation(id);
  if (previous && (previous.owner_id !== owner || previous.release_channel !== channel)) {
    throw new Error("Installation is unavailable for this account.");
  }
  if (removing) {
    if (previous) {
      await directusJson(`${collection}/${id}`, {
        method: "PATCH", body: {
          active: false, firebase_installation_id: null, firebase_id_hash: null,
          apns_device_token: null, apns_token_hash: null,
        },
      });
    }
    return { enrolled: false };
  }
  const registration = enrollment.parse(payload);
  const provider = "apnsToken" in registration ? "apns" : "fcm";
  if (previous && previous.provider !== provider) {
    throw new Error("Installation is unavailable for this notification provider.");
  }
  if ("firebaseId" in registration && !await androidOptions(channel)) {
    throw new Error("Android push is unavailable in this channel.");
  }
  const credentials = "apnsToken" in registration ? {
    apns_device_token: registration.apnsToken,
    apns_token_hash: createHash("sha256").update(registration.apnsToken).digest("hex"),
  } : {
    firebase_installation_id: registration.firebaseId,
    firebase_id_hash: createHash("sha256").update(registration.firebaseId).digest("hex"),
  };
  const properties = {
    provider, verified_email: value.verified_email.toLowerCase(), active: true,
    ...credentials, last_seen_at: new Date().toISOString(),
  };
  if (previous) {
    await directusJson(`${collection}/${id}`, { method: "PATCH", body: properties });
  } else {
    await directusJson(collection, {
      method: "POST", body: { ...properties, id, owner_id: owner, release_channel: channel },
    });
  }
  return { enrolled: true };
}

export async function nativeDeviceResponse(event: unknown, channel: SignalResultChannel): Promise<JsonRecord | null> {
  const parsed = envelope.safeParse(event);
  if (!parsed.success) return null;
  const request = parsed.data;
  const topic = `account.native-devices.${channel}.responses.v1`;
  if (request.route.handler !== `native-notification-devices-${channel}`
    || request.options.reply_topic !== topic || Date.parse(request.options.expires_at) <= Date.now()) return null;
  const response = {
    spec_version: "async.response.v1",
    request_id: request.request_id,
    client_id: request.client_id,
    completed_at: new Date().toISOString(),
  };
  try {
    const operation = request.route.operation;
    if (operation === "configure") {
      const options = await androidOptions(channel);
      return { ...response, status: "succeeded", response_payload: { available: Boolean(options), options } };
    }
    return {
      ...response, status: "succeeded",
      response_payload: await changeInstallation(channel, request.client_id, request.payload, operation === "revoke"),
    };
  } catch {
    return { ...response, status: "failed", error_payload: { code: "NATIVE_PUSH_ENROLLMENT_UNAVAILABLE" } };
  }
}

export async function watchNativeDevices(channel: SignalResultChannel): Promise<void> {
  const prefix = `account.native-devices.${channel}`;
  while (true) {
    try {
      await runJsonConsumer(`${prefix}.requests.v1`, `platform-native-devices-${channel}-v1`, async (event) => {
        const response = await nativeDeviceResponse(event, channel);
        if (response) await publishJson(`${prefix}.responses.v1`, String(response.request_id), response);
      }, { fromBeginning: true, skipInvalidJson: true });
    } catch {
      console.error("[platform-notification-service] Native device enrollment listener will retry", channel);
    }
    await new Promise((resolve) => setTimeout(resolve, 30_000));
  }
}

const feedback = z.object({
  post_id: z.string().regex(/^[1-9][0-9]{0,11}$/),
  topic_id: z.string().regex(/^[1-9][0-9]{0,11}$/),
  post_number: z.literal("1"),
  release_channel: z.literal("unclassified"),
  signal_feedback_channel: z.enum(["preview", "production"]),
});

export function feedbackAction(event: unknown) {
  const parsed = feedback.safeParse(event);
  if (!parsed.success) return null;
  const { post_id, topic_id, signal_feedback_channel } = parsed.data;
  const bytes = createHash("sha256").update(`signal-feedback-action:${signal_feedback_channel}:${post_id}`).digest();
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const id = bytes.subarray(0, 16).toString("hex");
  return {
    channel: signal_feedback_channel,
    topicId: topic_id,
    postId: post_id,
    actionId: `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`,
  };
}

export async function signalNativeFeedbackNotification(event: unknown, email: string, allDevices: boolean, clock = Date.now()) {
  const action = feedbackAction(event);
  if (!action || !allDevices) return null;
  const query = new URLSearchParams({
    "filter[verified_email][_eq]": email.toLowerCase(),
    "filter[release_channel][_eq]": action.channel,
    "filter[active][_eq]": "true",
    "filter[last_seen_at][_gt]": new Date(clock - 30 * 86400_000).toISOString(),
    "fields": "id,provider",
    "limit": "50",
  });
  const result = await directusJson<DirectusListResponse<{ id: string; provider: string }>>(`${collection}?${query}`);
  const devices = result.data ?? [];
  if (devices.length === 0) return null;
  return parseNotificationRequest({
    event_key: "signal.feedback.staff-alert",
    source: "discourse",
    channels: ["mobile_push"],
    recipients: devices.map(({ id, provider }) => ({
      type: "user", id, data: {
        native_installation_id: id,
        native_push_provider: provider,
        release_channel: action.channel,
        signal_feedback: { kind: "signal_feedback", request_id: action.actionId, topic_id: action.topicId, release_channel: action.channel },
      },
    })),
    subject: "New Signal feedback",
    body: "Reply to the sender from Internal.",
    idempotency_key: `discourse-android-post:${action.postId}`,
    correlation_id: action.actionId,
    scheduled_for: new Date(clock + 30_000).toISOString(),
    expires_at: new Date(clock + 900_000).toISOString(),
  });
}
