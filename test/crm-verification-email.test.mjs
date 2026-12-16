import assert from "node:assert/strict";
import test from "node:test";
import { crmVerificationEmailInput, crmVerificationRequested } from "../dist/notifications/crm-verification-email.js";

const event = {
  schemaVersion: 1,
  type: crmVerificationRequested,
  validationId: "b1f15a17-835e-4bcd-bdf4-77f3aeca7a45",
  email: "new-contact@example.test",
  confirmationCode: "x".repeat(43),
  expiresAt: "2026-12-17T10:00:00.000Z",
  expiresHours: 24,
  releaseChannel: "preview",
};
const now = Date.parse("2026-12-16T10:00:00.000Z");

test("a CRM verification request uses the standard email confirmation template and stable delivery key", () => {
  const input = crmVerificationEmailInput(event, now);
  assert.equal(input.event_key, "crm.external-signup.email-confirmation");
  assert.equal(input.notification_key, input.event_key);
  assert.equal(input.idempotency_key, `suncoast-crm:email-confirmation:${event.validationId}`);
  assert.equal(crmVerificationEmailInput(event, now + 1).idempotency_key, input.idempotency_key);
  assert.equal(input.expires_at, event.expiresAt);
  assert.equal(input.metadata.release_channel, "preview");
  assert.equal(crmVerificationEmailInput({ ...event, releaseChannel: "production" }, now).metadata.release_channel, "production");
  assert.deepEqual(input.channels, ["email"]);
  assert.equal(input.recipients.length, 1);
  assert.equal(input.recipients[0].address, event.email);
  const url = new URL(input.parameters.confirmation_url);
  assert.equal(url.origin, "https://login.suncoast.systems");
  assert.equal(url.pathname, "/crm-email-confirmation/confirm-email");
  assert.equal(url.searchParams.get("code"), event.confirmationCode);
});

test("expired, malformed and overridden link requests do not create a notification", () => {
  assert.equal(crmVerificationEmailInput(event, Date.parse(event.expiresAt)), null);
  assert.equal(crmVerificationEmailInput({ ...event, email: "a@example.test,b@example.test" }, now), null);
  assert.equal(crmVerificationEmailInput({ ...event, confirmationCode: "bad?code" }, now), null);
  assert.equal(crmVerificationEmailInput({ ...event, confirmationUrl: "https://example.test/fake" }, now), null);
  assert.equal(crmVerificationEmailInput({ ...event, releaseChannel: "unknown" }, now), null);
});

import { crmSignupReleaseChannel } from "../dist/notifications/email-validation.js";

test("uses the configured app origin for browser signup provenance", () => {
  const app = { preview_url: "https://www-preview.example.test", production_url: "https://www.example.test" };
  assert.equal(crmSignupReleaseChannel("https://www-preview.example.test", app), "preview");
  assert.equal(crmSignupReleaseChannel("https://www.example.test", app), "production");
  assert.equal(crmSignupReleaseChannel("https://www.example.test.other.test", app), undefined);
  assert.equal(crmSignupReleaseChannel("https://www.example.test", { ...app, preview_url: app.production_url }), undefined);
  assert.equal(crmSignupReleaseChannel("not-a-url", app), undefined);
});
