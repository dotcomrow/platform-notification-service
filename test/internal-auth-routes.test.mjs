import assert from "node:assert/strict";
import test from "node:test";
import {
  allowsBrowserPushTrustedTokens,
  allowsNotificationTemplatePreviewTrustedDirectusTokens,
} from "../dist/auth/internal-auth.js";

test("allows the trusted browser-push token on all ownership-protected mutation routes", () => {
  for (const path of [
    "/internal/browser-subscriptions",
    "/internal/browser-subscriptions/reconcile",
    "/internal/browser-subscriptions/delete",
    "/internal/browser-subscriptions/resolve",
  ]) {
    assert.equal(allowsBrowserPushTrustedTokens({ method: "POST", path }), true, path);
  }
});

test("does not extend the trusted browser-push token to unrelated routes or methods", () => {
  assert.equal(allowsBrowserPushTrustedTokens({
    method: "GET",
    path: "/internal/browser-subscriptions/reconcile",
  }), false);
  assert.equal(allowsBrowserPushTrustedTokens({
    method: "POST",
    path: "/internal/notifications",
  }), false);
});

test("allows trusted Directus client tokens for notification template previews", () => {
  assert.equal(allowsNotificationTemplatePreviewTrustedDirectusTokens({
    method: "POST",
    path: "/internal/templates/preview",
  }), true);
});

test("does not extend preview client tokens to other internal routes or methods", () => {
  for (const request of [
    { method: "GET", path: "/internal/templates/preview" },
    { method: "POST", path: "/internal/notifications/dispatch-due" },
    { method: "POST", path: "/internal/canaries/notifications" },
    { method: "POST", path: "/internal/browser-subscriptions/search" },
  ]) {
    assert.equal(
      allowsNotificationTemplatePreviewTrustedDirectusTokens(request),
      false,
      `${request.method} ${request.path}`,
    );
  }
});
