import assert from "node:assert/strict";
import test from "node:test";
import { communityActivityNotification } from "../dist/notifications/community-activity.js";

const email = "admin@example.test";
const options = { email, productionSiteEnabled: true };
const clock = Date.parse("2026-12-16T00:00:00Z");
const event = { schema_version: 1, topic_id: "15", post_id: "21", post_number: "1", release_channel: "preview" };

test("maps new discussions and replies to the correct site and the administrator's saved browser routing", () => {
  const topic = communityActivityNotification(event, options, clock);
  assert.equal(topic.event_key, "community.discussion.created");
  assert.equal(topic.idempotency_key, "discourse-post:21");
  assert.equal(topic.scheduled_for, "2026-12-16T00:00:30.000Z");
  assert.deepEqual(topic.channels, ["browser_push"]);
  assert.deepEqual(topic.recipients, [{ type: "email", address: email, data: {} }]);
  assert.equal(topic.data.browser_push_device_target, undefined, "the shared router must read the saved preference");
  assert.equal(topic.presentation.url, "https://www-preview.suncoast.systems/community?topic=15&post=21");
  assert.equal(topic.presentation.navigation_kind, "community.activity");

  const reply = communityActivityNotification({ ...event, post_id: "23", post_number: "2", release_channel: "production" }, options, clock);
  assert.equal(reply.event_key, "community.reply.created");
  assert.equal(reply.presentation.actions[0].url, "https://www.suncoast.systems/community?topic=15&post=23");
  assert.notEqual(reply.idempotency_key, topic.idempotency_key);
  const beforeLaunch = communityActivityNotification(
    { ...event, post_id: "23", post_number: "2", release_channel: "production" },
    { ...options, productionSiteEnabled: false }, clock
  );
  assert.equal(beforeLaunch.metadata.release_channel, "production");
  assert.equal(beforeLaunch.presentation.url, "https://discourse.teleport.app.suncoast.systems/t/discussion/15/2");
});

test("unclassified discussion links stay in the staff app and malformed events are discarded", () => {
  const activity = communityActivityNotification({ ...event, release_channel: "unclassified" }, options, clock);
  assert.equal(activity.presentation.url, "https://discourse.teleport.app.suncoast.systems/t/discussion/15/1");
  assert.equal(communityActivityNotification({ ...event, release_channel: "other" }, options, clock), null);
  assert.equal(communityActivityNotification({ ...event, topic_id: "15?return=https://example.test" }, options, clock), null);
  assert.equal(communityActivityNotification({ ...event, recipient: "other@example.test" }, options, clock), null);
});
