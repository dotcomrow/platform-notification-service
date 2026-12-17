import { z } from "zod";
import { parseNotificationRequest } from "./validation.js";

export type SignalResultChannel = "preview" | "production";

const notificationEvent = z.strictObject({
  schema_version: z.literal(1),
  release_channel: z.enum(["preview", "production"]),
  run_id: z.uuid(),
  kind: z.enum(["automatic", "test"]),
  recipient_email: z.email().max(254),
  subject: z.string().trim().min(1).max(100),
  body: z.string().trim().min(1).max(240),
});

export function signalResultNotification(event: unknown, channel: SignalResultChannel, origin: string) {
  const parsed = notificationEvent.safeParse(event);
  if (!parsed.success || parsed.data.release_channel !== channel) return null;
  const value = parsed.data;
  return parseNotificationRequest({
    event_key: "signal.result-action.notification",
    source: "signal",
    channels: ["browser_push"],
    recipients: [{ type: "email", address: value.recipient_email }],
    subject: value.kind === "test" ? `Signal test: ${value.subject}` : value.subject,
    body: value.body,
    metadata: { release_channel: channel, result_action_run_id: value.run_id, sent_from_url: origin },
    presentation: { url: new URL("/?view=result-actions", origin).href },
    idempotency_key: `signal-${channel}-result-action:${value.run_id}`,
    correlation_id: value.run_id,
  });
}
