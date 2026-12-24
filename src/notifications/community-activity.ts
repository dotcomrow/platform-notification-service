import { z } from "zod";
import { parseNotificationRequest } from "./validation.js";

const numericId = z.string().regex(/^[1-9][0-9]{0,11}$/);
const activityEvent = z.object({
  schema_version: z.literal(1),
  post_id: numericId,
  topic_id: numericId,
  post_number: numericId,
  release_channel: z.enum(["preview", "production", "unclassified"]),
  signal_feedback_channel: z.enum(["preview", "production"]).optional(),
}).strict();

export function communityActivityNotification(
  event: unknown, options: { email: string; productionSiteEnabled: boolean }, clock = Date.now()
) {
  const parsed = activityEvent.safeParse(event);
  if (!parsed.success) return null;
  const { post_id, topic_id, post_number, release_channel } = parsed.data;
  const isReply = post_number !== "1";
  const environment = release_channel === "unclassified" ? "Staff" : release_channel === "preview" ? "Preview" : "Production";
  const staffOnly = release_channel === "unclassified" || (release_channel === "production" && !options.productionSiteEnabled);
  const url = staffOnly
    ? `https://discourse.teleport.app.suncoast.systems/t/discussion/${topic_id}/${post_number}`
    : `https://${release_channel === "preview" ? "www-preview" : "www"}.suncoast.systems/community?topic=${topic_id}&post=${post_id}`;
  const key = `discourse-post:${post_id}`;

  return parseNotificationRequest({
    event_key: isReply ? "community.reply.created" : "community.discussion.created",
    source: "discourse",
    channels: ["browser_push"],
    recipients: [{ type: "email", address: options.email }],
    metadata: { release_channel, topic_id, post_id },
    subject: `${environment} Community: ${isReply ? "new reply" : "new discussion"}`,
    body: isReply ? "A reply was posted in Community." : "A discussion was started in Community.",
    presentation: {
      url,
      navigation_kind: "community.activity",
      actions: [{ id: "open-discussion", label: "Open discussion", url }],
    },
    idempotency_key: key,
    correlation_id: key,
    // Persist the request before acknowledging the source event.
    scheduled_for: new Date(clock + 30_000).toISOString(),
  });
}
