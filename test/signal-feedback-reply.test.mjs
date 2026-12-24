import assert from "node:assert/strict";
import test from "node:test";
import { signalFeedbackReplyNotification } from "../dist/notifications/signal-feedback-reply.js";

const event = {
  schema_version: 1,
  release_channel: "preview",
  request_id: "12345678-1234-4234-9234-123456789012",
  topic_id: "31",
  post_id: "57",
  recipient_user_id: "google:feedback-owner",
  message: "Thanks for reporting this.",
};

test("feedback replies use the verified owner and the matching Signal origin", () => {
  for (const channel of ["preview", "production"]) {
    const origin = `https://signal-${channel}.example`;
    const request = signalFeedbackReplyNotification({ ...event, release_channel: channel }, channel, origin);
    assert.equal(request.recipients[0].type, "user");
    assert.equal(request.recipients[0].id, event.recipient_user_id);
    assert.equal(request.metadata.sent_from_url, origin);
    assert.equal(request.presentation.url, `${origin}/?view=feedback`);
    assert.equal(request.body, event.message);
    assert.equal(request.idempotency_key, `signal-${channel}-feedback-reply:57`);
  }
});

test("feedback replies reject cross-environment events and alternate recipient fields", () => {
  assert.equal(signalFeedbackReplyNotification(event, "production", "https://signal.example"), null);
  assert.equal(signalFeedbackReplyNotification({ ...event, recipient_email: "someone@example.com" }, "preview", "https://signal-preview.example"), null);
});
