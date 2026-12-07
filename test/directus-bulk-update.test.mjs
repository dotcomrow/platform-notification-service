import assert from "node:assert/strict";
import test from "node:test";
import { directusBulkUpdateBody } from "../dist/notifications/directus.js";

test("wraps filtered Directus updates in the required data property", () => {
  assert.deepEqual(directusBulkUpdateBody({
    status: "scheduled",
    dispatch_lease_id: null,
  }), {
    data: {
      status: "scheduled",
      dispatch_lease_id: null,
    },
  });
});
