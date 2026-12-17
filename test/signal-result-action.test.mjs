import assert from "node:assert/strict";
import test from "node:test";
import { signalResultNotification } from "../dist/notifications/signal-result-action.js";

const origin = "https://research-preview.suncoast.systems";
const event = {
  schema_version: 1, release_channel: "preview", run_id: "da4f1ae2-f8f7-4668-a4c7-fcac26139fb1",
  kind: "test", recipient_email: "signal@example.test", subject: "Result", body: "Matched",
};

test("a preview result uses the owner address and the shared saved device routing", () => {
  const input = signalResultNotification(event, "preview", origin);
  assert.deepEqual(input.recipients, [{ type: "email", address: event.recipient_email, data: {} }]);
  assert.deepEqual(input.channels, ["browser_push"]);
  assert.equal(input.metadata.sent_from_url, origin);
  assert.equal(input.presentation.url, origin + "/?view=result-actions");
  assert.equal(input.data.browser_push_device_target, undefined);
  assert.equal(input.idempotency_key, "signal-preview-result-action:" + event.run_id);
  assert.equal(input.subject, "Signal test: Result");
});

test("the preview consumer drops production messages and unrecognized fields", () => {
  assert.equal(signalResultNotification({ ...event, release_channel: "production" }, "preview", origin), null);
  assert.equal(signalResultNotification({ ...event, url: "https://other.example.test" }, "preview", origin), null);
});


test("production keeps its own origin and rejects preview events", () => {
  const productionOrigin = "https://research.suncoast.systems";
  const input = signalResultNotification({ ...event, release_channel: "production" }, "production", productionOrigin);
  assert.equal(input.metadata.sent_from_url, productionOrigin);
  assert.equal(input.presentation.url, productionOrigin + "/?view=result-actions");
  assert.equal(input.idempotency_key, "signal-production-result-action:" + event.run_id);
  assert.equal(signalResultNotification(event, "production", productionOrigin), null);
});
