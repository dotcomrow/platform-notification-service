import { z } from "zod";
import { parseNotificationRequest } from "./validation.js";

const bodySchema = z.strictObject({
  order_id: z.uuidv4(),
  email: z.email().max(254).transform((value) => value.toLowerCase())
});

const previewEmail = {
  onboarding: {
    event: "access_ready",
    parameters: { app_url: "https://research-preview.suncoast.systems/" }
  },
  cancellation: {
    event: "subscription_canceled",
    parameters: {
      account_url: "https://auth.suncoast.systems/realms/external/account/?referrer_uri=https%3A%2F%2Fresearch-preview.suncoast.systems%2F#suncoast-transactions"
    }
  }
};

export const signalPreviewEmailPaths = ["onboarding", "cancellation"] as const;

export function signalPreviewEmailInput(kind: typeof signalPreviewEmailPaths[number], body: unknown, now = Date.now()) {
  const { order_id, email } = bodySchema.parse(body);
  const { event, parameters } = previewEmail[kind];
  return parseNotificationRequest({
    event_key: `billing.signal.preview.${event}`,
    source: "platform-billing-preview",
    notification_key: `signal.preview.${kind}`,
    locale: "en",
    channels: ["email"],
    recipients: [{ type: "email", address: email, channels: ["email"] }],
    parameters,
    metadata: { release_channel: "preview", message_class: "transactional" },
    idempotency_key: `billing:signal:preview:${kind}:${order_id}`,
    correlation_id: order_id,
    // Persist through the existing scheduler before attempting the Kafka publish.
    scheduled_for: new Date(now + 30_000).toISOString()
  });
}
