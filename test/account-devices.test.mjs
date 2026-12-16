import assert from "node:assert/strict";
import test from "node:test";
import { listAccountNotificationDevices } from "../dist/notifications/account-devices.js";

const id = (number) => `8e851081-1868-4b04-ac82-${String(number).padStart(12, "0")}`;

test("lists only the verified mailbox and returns safe device fields", async () => {
  const result = await listAccountNotificationDevices("Owner@example.com", "", async (path) => {
    const filters = new URL(path, "http://directus.test").searchParams;
    assert.equal(filters.get("filter[user_email][_icontains]"), "owner@example.com");
    return { data: [
      { id: id(1), user_email: "OWNER@example.com", status: "active", permission: "granted",
        user_agent: "Windows Chrome/96", capabilities_json: { origin: "https://www.suncoast.systems" },
        endpoint: "https://push.example/private", auth: "private" },
      { id: id(2), user_email: "other-owner@example.com", status: "active" },
      { id: id(3), user_email: "owner@example.com", status: "superseded" },
    ] };
  });

  assert.deepEqual(result, { devices: [{ browser: "Chrome on Windows", site: "www.suncoast.systems",
    status: "active", last_seen_at: null }], next_cursor: null });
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
  assert.deepEqual(second, { devices: [{ browser: "Browser", site: null, status: "inactive", last_seen_at: null }], next_cursor: null });
});

test("rejects an absent account email or malformed continuation before querying storage", async () => {
  const get = () => assert.fail("unscoped storage query");
  await assert.rejects(listAccountNotificationDevices("", "", get), /Invalid account device scope/);
  await assert.rejects(listAccountNotificationDevices("owner@example.com", "arbitrary", get), /Invalid account device scope/);
});
