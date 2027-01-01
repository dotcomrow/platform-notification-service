import { z } from "zod";
import { parseNotificationRequest } from "./validation.js";

const productionBodySchema = z.strictObject({
  order_id: z.uuidv4(),
  email: z.email().max(254).transform((value) => value.toLowerCase()),
  app_url: z.url().refine((value) => {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname.endsWith(".suncoast.systems") &&
      !url.port && !url.username && !url.password;
  }),
});

export function signalProductionWelcomeInput(body: unknown, now = Date.now()) {
  const { order_id, email, app_url } = productionBodySchema.parse(body);
  return parseNotificationRequest({
    event_key: "billing.signal.production.access_ready",
    source: "platform-billing-production",
    notification_key: "signal.production.onboarding",
    locale: "en",
    channels: ["email"],
    recipients: [{ type: "email", address: email, channels: ["email"] }],
    parameters: { app_url },
    metadata: { release_channel: "production", message_class: "transactional" },
    idempotency_key: `billing:signal:production:onboarding:${order_id}`,
    correlation_id: order_id,
    scheduled_for: new Date(now + 30_000).toISOString()
  });
}
