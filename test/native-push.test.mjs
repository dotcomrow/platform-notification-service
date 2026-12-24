import assert from "node:assert/strict";
import test from "node:test";
import { feedbackAction, nativeDeviceResponse } from "../dist/notifications/native-push.js";

const staffEvent = {
  schema_version: 1, post_id: "23", topic_id: "42", post_number: "1",
  release_channel: "unclassified", signal_feedback_channel: "preview",
};

test("only the first private Signal feedback post produces an actionable alert", () => {
  const preview = feedbackAction(staffEvent);
  assert.equal(preview.topicId, "42");
  assert.equal(preview.channel, "preview");
  assert.equal(feedbackAction(staffEvent).actionId, preview.actionId);
  assert.notEqual(feedbackAction({ ...staffEvent, signal_feedback_channel: "production" }).actionId, preview.actionId);
  assert.equal(feedbackAction({ ...staffEvent, post_number: "2" }), null);
  assert.equal(feedbackAction({ ...staffEvent, release_channel: "preview" }), null);
  assert.equal(feedbackAction({ ...staffEvent, signal_feedback_channel: undefined }), null);
});

test("enrollment consumer rejects a mismatched topic, identity, operation, or expiration", async () => {
  const request = {
    spec_version: "async.request.v1", request_id: "12345678-1234-4234-9234-123456789012",
    client_id: "google:staff-user",
    route: { handler: "native-notification-devices-preview", operation: "register" },
    options: { reply_topic: "account.native-devices.preview.responses.v1", expires_at: new Date(Date.now() + 60_000).toISOString() },
    payload: {},
  };
  assert.equal(await nativeDeviceResponse(request, "production"), null);
  assert.equal(await nativeDeviceResponse({ ...request, client_id: "account:staff-user" }, "preview"), null);
  const linkedStaff = await nativeDeviceResponse({
    ...request,
    client_id: "github:12345",
    route: { ...request.route, operation: "revoke" },
  }, "preview");
  // The signed-in staff identity reaches payload validation (the fixture has
  // no installation ID), instead of being discarded as an invalid envelope.
  assert.equal(linkedStaff?.client_id, "github:12345");
  assert.equal(linkedStaff?.error_payload.code, "NATIVE_PUSH_ENROLLMENT_UNAVAILABLE");
  assert.equal(await nativeDeviceResponse({ ...request, route: { ...request.route, operation: "arbitrary" } }, "preview"), null);
  assert.equal(await nativeDeviceResponse({
    ...request, options: { ...request.options, expires_at: "2000-01-01T00:00:00Z" },
  }, "preview"), null);
});
