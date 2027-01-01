import assert from "node:assert/strict";
import test from "node:test";
import { signalProductionWelcomeInput } from "../dist/notifications/signal-production-welcome.js";

test("production welcome uses the billing order and current application URL", () => {
  const body = {
    order_id: "27d2422a-6092-45aa-b406-e648da24ce68",
    email: "Fresh@example.test",
    app_url: "https://renamed-app.suncoast.systems/",
  };
  const input = signalProductionWelcomeInput(body, 1_800_000_000_000);
  assert.equal(input.notification_key, "signal.production.onboarding");
  assert.equal(input.metadata.release_channel, "production");
  assert.deepEqual(input.parameters, { app_url: body.app_url });
  assert.deepEqual(input.recipients, [{ type: "email", address: "fresh@example.test", channels: ["email"], data: {} }]);
  assert.equal(input.idempotency_key, signalProductionWelcomeInput(body, 1_800_000_030_000).idempotency_key);
  assert.throws(() => signalProductionWelcomeInput({ ...body, app_url: "https://example.test/" }));
  assert.throws(() => signalProductionWelcomeInput({ ...body, notification_key: "another.message" }));
});
