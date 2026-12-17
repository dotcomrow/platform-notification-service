import assert from "node:assert/strict";
import test from "node:test";
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from "undici";

const directusUrl = "http://directus.test";
process.env.DIRECTUS_BASE_URL = directusUrl;
process.env.DIRECTUS_STATIC_TOKEN = "test-token";
const { setBrowserPushSubscriptionRouting } = await import("../dist/notifications/directus.js");

test("saves All devices without updating a revoked browser subscription", async (t) => {
  const email = "owner@example.com";
  const collection = "/items/platform_notification_browser_subscriptions";
  const devices = [
    { id: "favorite", status: "active", permission: "granted", endpoint_hash: "hash-a", is_preferred: true,
      is_notification_target: true, browser_push_device_target: "favorite_device" },
    { id: "secondary", status: "active", permission: "granted", endpoint_hash: "hash-b", is_preferred: false,
      is_notification_target: false, browser_push_device_target: "favorite_device" },
    { id: "revoked", status: "revoked", permission: "default", endpoint_hash: null, is_preferred: false,
      is_notification_target: false, browser_push_device_target: null },
  ].map((device) => ({ ...device, user_email: email }));
  const written = [];
  const dispatcher = getGlobalDispatcher();
  const directus = new MockAgent();
  directus.disableNetConnect();
  setGlobalDispatcher(directus);
  t.after(async () => {
    setGlobalDispatcher(dispatcher);
    await directus.close();
  });
  const pool = directus.get(directusUrl);
  pool.intercept({ path: (path) => path.startsWith(collection + "?"), method: "GET" })
    .reply(({ path }) => {
      const query = new URL(path, directusUrl).searchParams;
      const id = query.get("filter[id][_eq]");
      const status = query.get("filter[status][_eq]");
      const data = devices.filter((device) => (!id || device.id === id) && (!status || device.status === status));
      return { statusCode: 200, data: { data } };
    }).persist();
  pool.intercept({ path: (path) => path.startsWith(collection + "/"), method: "PATCH" })
    .reply(({ path, body }) => {
      const device = devices.find(({ id }) => path === collection + "/" + id);
      assert.ok(device);
      written.push(device.id);
      // Directus preserves a revoked device's routing fields even if the update returns HTTP 200.
      if (device.status === "active") Object.assign(device, JSON.parse(body));
      return { statusCode: 200, data: { data: device } };
    }).persist();

  assert.deepEqual(await setBrowserPushSubscriptionRouting({
    user_email: email,
    browser_push_device_target: "all_devices",
  }), {
    browser_push_device_target: "all_devices",
    eligible_device_count: 2,
    selected_device_count: 2,
    selected_browser_subscription_ids: ["favorite", "secondary"],
  });
  assert.deepEqual(written, ["favorite", "secondary"]);
  assert.equal(devices[0].is_preferred, true);
  assert.equal(devices[2].browser_push_device_target, null);
});
