import { z } from "zod";
import type { SignalResultChannel } from "./signal-result-action.js";
import { parseNotificationRequest } from "./validation.js";

export const signalFeedbackReplyEvent = "signal.feedback.staff-reply";

const reference = z.string().regex(/^[1-9][0-9]{0,11}$/);
const staffReply = z.strictObject({
  schema_version: z.literal(1),
  release_channel: z.enum(["preview", "production"]),
  request_id: z.uuidv4(),
  topic_id: reference,
  post_id: reference,
  recipient_user_id: z.string().regex(/^google:[A-Za-z0-9_-]{1,128}$/),
  message: z.string().trim().min(1).refine((value) => Array.from(value).length <= 240),
});

export function signalFeedbackReplyNotification(event: unknown, channel: SignalResultChannel, origin: string) {
  const parsed = staffReply.safeParse(event);
  if (!parsed.success || parsed.data.release_channel !== channel) return null;
  const { recipient_user_id, topic_id, post_id, request_id, message } = parsed.data;
  return parseNotificationRequest({
    event_key: signalFeedbackReplyEvent,
    source: "signal",
    channels: ["browser_push"],
    recipients: [{ type: "user", id: recipient_user_id }],
    subject: "The Signal team replied to your feedback",
    body: message,
    metadata: { release_channel: channel, topic_id, sent_from_url: origin },
    presentation: { url: new URL("/?view=feedback", origin).href },
    idempotency_key: `signal-${channel}-feedback-reply:${post_id}`,
    correlation_id: request_id,
  });
}
