import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { signalPreviewOnboardingInput } from "../dist/notifications/signal-preview-onboarding.js";

test("Signal preview intake queues the one configured transaction under a stable order key", () => {
  const orderId = randomUUID();
  const now = Date.parse("2026-12-13T12:00:00Z");
  const body = { order_id: orderId, email: "Preview@EXAMPLE.test" };
  const input = signalPreviewOnboardingInput(body, now);

  assert.equal(input.event_key, "billing.signal.preview.access_ready");
  assert.equal(input.notification_key, "signal.preview.onboarding");
  assert.equal(input.source, "platform-billing-preview");
  assert.deepEqual(input.channels, ["email"]);
  assert.deepEqual(input.recipients, [{ type: "email", address: "preview@example.test", channels: ["email"], data: {} }]);
  assert.equal(input.parameters.app_url, "https://research-preview.suncoast.systems/");
  assert.deepEqual(input.metadata, { release_channel: "preview", message_class: "transactional" });
  assert.equal(input.correlation_id, orderId);
  assert.equal(input.idempotency_key, signalPreviewOnboardingInput(body, now + 60_000).idempotency_key);
  assert.equal(input.scheduled_for, "2026-12-13T12:00:30.000Z");
});

test("Signal preview intake rejects invalid details and overrides of the fixed message", () => {
  const valid = { order_id: randomUUID(), email: "preview@example.test" };
  for (const body of [
    { ...valid, order_id: "name" },
    { ...valid, email: "preview@example.test,other@example.test" },
    { ...valid, template_key: "another" },
    { ...valid, recipients: [] },
    { ...valid, parameters: { app_url: "https://other.example.test" } },
    { ...valid, subject: "custom" }
  ]) {
    assert.throws(() => signalPreviewOnboardingInput(body));
  }
});
