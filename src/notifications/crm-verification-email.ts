import { z } from "zod";
import { config } from "../config.js";
import { parseNotificationRequest } from "./validation.js";

export const crmVerificationRequested = "crm.email-validation.requested";
const confirmationTemplate = "crm.external-signup.email-confirmation";
const verificationRequest = z.strictObject({
  schemaVersion: z.literal(1),
  type: z.literal(crmVerificationRequested),
  validationId: z.uuid(),
  email: z.email().max(254),
  confirmationCode: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  expiresAt: z.iso.datetime(),
  expiresHours: z.number().int().min(1).max(168),
  releaseChannel: z.enum(["preview", "production"]).optional(),
});

export function crmVerificationEmailInput(event: unknown, now = Date.now()) {
  const parsed = verificationRequest.safeParse(event);
  if (!parsed.success) {
    console.warn("Ignoring malformed CRM email verification request");
    return null;
  }
  const { validationId, email, confirmationCode, expiresAt, expiresHours, releaseChannel } = parsed.data;
  if (Date.parse(expiresAt) <= now) return null;

  const url = new URL(config.crmEmailConfirmationPublicUrl);
  url.searchParams.set("code", confirmationCode);
  const link = url.toString();
  const key = `suncoast-crm:email-confirmation:${validationId}`;
  return parseNotificationRequest({
    source: "suncoast-crm-api", event_key: confirmationTemplate, notification_key: confirmationTemplate,
    severity: "info", priority: "normal", locale: "en", channels: ["email"],
    recipients: [{ type: "email", address: email, channels: ["email"] }],
    parameters: { confirmation_url: link, expires_hours: expiresHours },
    subject: "Confirm your email address",
    body: `Confirm your email address by opening this link:\n\n${link}\n\nThis link expires in ${expiresHours} hours.`,
    idempotency_key: key, dedupe_key: key, correlation_id: validationId, expires_at: expiresAt,
    ...(releaseChannel ? { metadata: { release_channel: releaseChannel } } : {}),
  });
}
