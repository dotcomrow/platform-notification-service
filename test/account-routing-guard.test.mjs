import assert from "node:assert/strict";
import test from "node:test";
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from "undici";

const directusUrl = "http://directus.test";
process.env.DIRECTUS_BASE_URL = directusUrl;
process.env.DIRECTUS_STATIC_TOKEN = "test-token";
const { setAccountNotificationRouting } = await import("../dist/notifications/account-devices.js");

const uuid = (n) => `c0408120-0876-4be8-aec9-${String(n).padStart(12, "0")}`;

test("Favorite writes are guarded by the current exact owner and All devices preserves the favorite", async (t) => {
  const owner = "owner@example.com";
  const rows = [
    { id: uuid(1), user_email: "Owner@example.com", is_preferred: true, is_notification_target: true },
    { id: uuid(2), user_email: owner, is_preferred: false, is_notification_target: false },
    { id: uuid(3), user_email: "other-owner@example.com", is_preferred: false, is_notification_target: false },
  ].map((row) => ({
    ...row, status: "active", permission: "granted", endpoint_hash: "fixture",
    browser_push_device_target: "favorite_device",
  }));
  const directus = new MockAgent();
  const original = getGlobalDispatcher();
  directus.disableNetConnect();
  setGlobalDispatcher(directus);
  t.after(async () => { setGlobalDispatcher(original); await directus.close(); });
  const pool = directus.get(directusUrl);
  const collection = "/items/platform_notification_browser_subscriptions";
  let writes = 0;
  pool.intercept({ path: (path) => path.startsWith(collection + "?"), method: "GET" })
    .reply(200, () => ({ data: rows })).persist();
  pool.intercept({ path: collection, method: "PATCH" }).reply(({ body }) => {
    const { query, data } = JSON.parse(body);
    const { id, user_email, status } = query.filter;
    const row = rows.find((item) => item.id === id._eq);
    assert.ok(row);
    assert.equal(user_email._eq, row.user_email);
    assert.equal(status._eq, "active");
    assert.notEqual(row.id, uuid(3));
    writes++;
    Object.assign(row, data);
    return { statusCode: 200, data: { data: [{ id: row.id }] } };
  }).persist();

  await assert.rejects(setAccountNotificationRouting(owner, "favorite_device", uuid(3)), /Choose a favorite/);
  assert.equal(writes, 0);
  await assert.rejects(setAccountNotificationRouting("unregistered@example.com", "all_devices", ""), /No active/);

  await setAccountNotificationRouting(owner, "favorite_device", uuid(2));
  assert.deepEqual(rows.slice(0, 2).map(row => [row.is_preferred, row.is_notification_target]), [[false, false], [true, true]]);

  await setAccountNotificationRouting(owner, "all_devices", "");
  assert.deepEqual(rows.slice(0, 2).map(row => [row.is_preferred, row.is_notification_target]), [[false, true], [true, true]]);
  assert.equal(rows[2].browser_push_device_target, "favorite_device");
});
