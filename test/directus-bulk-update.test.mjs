import assert from "node:assert/strict";
import test from "node:test";
import { directusBulkUpdateBody } from "../dist/notifications/directus.js";

test("wraps filtered Directus updates in the required data and query properties", () => {
  assert.deepEqual(directusBulkUpdateBody({
    status: "scheduled",
    dispatch_lease_id: null,
  }, {
    filter: {
      status: { _eq: "dispatching" },
    },
    fields: ["id"],
    limit: 100,
  }), {
    data: {
      status: "scheduled",
      dispatch_lease_id: null,
    },
    query: {
      filter: {
        status: { _eq: "dispatching" },
      },
      fields: ["id"],
      limit: 100,
    },
  });
});
