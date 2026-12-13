import { z } from "zod";
import { parseNotificationRequest } from "./validation.js";

const bodySchema = z.strictObject({
  order_id: z.uuidv4(),
  email: z.email().max(254).transform((value) => value.toLowerCase())
});

export function signalPreviewOnboardingInput(body: unknown, now = Date.now()) {
  const { order_id, email } = bodySchema.parse(body);
  return parseNotificationRequest({
    event_key: "billing.signal.preview.access_ready",
    source: "platform-billing-preview",
    notification_key: "signal.preview.onboarding",
    locale: "en",
    channels: ["email"],
    recipients: [{ type: "email", address: email, channels: ["email"] }],
    parameters: { app_url: "https://research-preview.suncoast.systems/" },
    metadata: { release_channel: "preview", message_class: "transactional" },
    idempotency_key: `billing:signal:preview:onboarding:${order_id}`,
    correlation_id: order_id,
    // Persist through the existing scheduler before attempting the Kafka publish.
    scheduled_for: new Date(now + 30_000).toISOString()
  });
}
