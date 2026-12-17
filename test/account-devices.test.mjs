import assert from "node:assert/strict";
import test from "node:test";
import { listAccountNotificationDevices, removeAccountNotificationDevice, setAccountNotificationRouting } from "../dist/notifications/account-devices.js";

const id = (number) => `8e851081-1868-4b04-ac82-${String(number).padStart(12, "0")}`;

test("lists only the verified mailbox and returns safe device fields", async () => {
  const result = await listAccountNotificationDevices("Owner@example.com", "", async (path) => {
    const filters = new URL(path, "http://directus.test").searchParams;
    assert.equal(filters.get("filter[user_email][_icontains]"), "owner@example.com");
    return { data: [
      { id: id(1), user_email: "OWNER@example.com", status: "active", permission: "granted",
        user_agent: "Windows Chrome/96", capabilities_json: { origin: "https://www.suncoast.systems" },
        endpoint: "https://push.example/private", auth: "private", endpoint_hash: "private-hash",
        is_preferred: true, browser_push_device_target: "favorite_device" },
      { id: id(2), user_email: "other-owner@example.com", status: "active" },
      { id: id(3), user_email: "owner@example.com", status: "superseded" },
      { id: id(4), user_email: "owner@example.com", status: "revoked" },
    ] };
  });

  assert.deepEqual(result, { devices: [{ id: id(1), browser: "Chrome on Windows", site: "www.suncoast.systems",
    status: "active", last_seen_at: null, favorite: true, routing_target: "favorite_device", routing_eligible: true }], next_cursor: null });
});

test("continues after the last displayed device without dropping rows", async () => {
  const rows = Array.from({ length: 31 }, (_, index) => ({
    id: id(index + 1), user_email: "owner@example.com", status: "inactive",
    capabilities_json: { origin: "https://other.example" },
  }));
  const get = async (path) => {
    const after = new URL(path, "http://directus.test").searchParams.get("filter[id][_gt]");
    return { data: rows.filter((row) => !after || row.id > after) };
  };
  const first = await listAccountNotificationDevices("owner@example.com", "", get);
  assert.equal(first.devices.length, 30);
  assert.equal(first.next_cursor, id(30));
  const second = await listAccountNotificationDevices("owner@example.com", first.next_cursor, get);
  assert.deepEqual(second, { devices: [{ id: id(31), browser: "Browser", site: null, status: "inactive", last_seen_at: null, favorite: false, routing_target: null, routing_eligible: false }], next_cursor: null });
});

test("rejects an absent account email or malformed continuation before querying storage", async () => {
  const get = () => assert.fail("unscoped storage query");
  await assert.rejects(listAccountNotificationDevices("", "", get), /Invalid account device scope/);
  await assert.rejects(listAccountNotificationDevices("owner@example.com", "arbitrary", get), /Invalid account device scope/);
});

test("removes only the selected device and retries safely", async () => {
  const row = { id: id(2), user_email: "Owner@example.com", status: "active" };
  let updates = 0;
  const request = async (path, options) => {
    const url = new URL(path, "https://directus.test");
    if (!options) {
      assert.equal(url.searchParams.get("filter[id][_eq]"), row.id);
      return { data: [row] };
    }
    assert.ok(url.pathname.endsWith("/" + row.id));
    assert.deepEqual(options, {
      method: "PATCH",
      body: { status: "revoked", metadata_json: { account_removal_email: "owner@example.com" } },
    });
    updates++;
    row.status = "revoked";
    return { data: { ...row, metadata_json: { account_removed_at: "2026-12-16T00:00:00Z" } } };
  };
  assert.deepEqual(await removeAccountNotificationDevice(" Owner@example.com ", row.id, request), { removed: true });
  assert.deepEqual(await removeAccountNotificationDevice("owner@example.com", row.id, request), { removed: true });
  assert.equal(updates, 1);
});

test("fails uniformly for unowned, missing and superseded device IDs", async () => {
  const rows = [
    [],
    [{ id: id(2), user_email: "other-owner@example.com", status: "active" }],
    [{ id: id(2), user_email: "other-owner@example.com", status: "revoked" }],
    [{ id: id(2), user_email: "owner@example.com", status: "superseded" }],
  ];
  for (const data of rows) {
    await assert.rejects(removeAccountNotificationDevice("owner@example.com", id(2), async (_, options) => {
      assert.equal(options, undefined);
      return { data };
    }), /Notification device is unavailable/);
  }
});

test("requires an actual database revocation before reporting success", async () => {
  const request = async (_, options) => {
    const row = { id: id(2), user_email: "owner@example.com", status: "active" };
    return options ? { data: { ...row, status: "revoked" } } : { data: [row] };
  };
  await assert.rejects(removeAccountNotificationDevice("owner@example.com", id(2), request), /could not be confirmed/);
});

test("account routing uses only the verified email and validates the favorite before reaching the shared writer", async () => {
  const saved = [];
  const set = async (input, options) => {
    saved.push({ input, options });
    return { browser_push_device_target: input.browser_push_device_target };
  };
  assert.deepEqual(await setAccountNotificationRouting("OWNER@example.com", "favorite_device", id(2), set),
    { routing_target: "favorite_device", favorite_device_id: id(2) });
  assert.deepEqual(saved, [{
    input: { user_email: "owner@example.com", browser_push_device_target: "favorite_device" },
    options: { accountOwner: true, favoriteDeviceId: id(2) },
  }]);
  assert.deepEqual(await setAccountNotificationRouting("owner@example.com", "all_devices", "", set),
    { routing_target: "all_devices", favorite_device_id: null });
  await assert.rejects(setAccountNotificationRouting("owner@example.com", "all_devices", id(2), set));
  await assert.rejects(setAccountNotificationRouting("owner@example.com", "favorite_device", "", set));
  await assert.rejects(setAccountNotificationRouting("owner@example.com", "current_device", "", set));
  assert.equal(saved.length, 2);
});
