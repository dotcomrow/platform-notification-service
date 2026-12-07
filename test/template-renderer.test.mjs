import assert from "node:assert/strict";
import test from "node:test";
import { normalizeCommunicationDocument, renderCommunicationDocument } from "../dist/notifications/template-renderer.js";

test("renders an email-safe responsive block document", () => {
  const document = normalizeCommunicationDocument({
    version: 1,
    preheader: "Welcome {{name}}",
    theme: { accent_color: "#1769e0", content_width: 620 },
    blocks: [
      { id: "heading", type: "heading", text: "Hello {{name}}", level: 1 },
      { id: "body", type: "paragraph", text: "Your account is ready." },
      { id: "button", type: "button", text: "Open account", url: "https://www.suncoast.systems/profile" }
    ]
  });
  assert.ok(document);
  const result = renderCommunicationDocument({
    channel: "email",
    document,
    parameters: { name: "Chris" },
    subject: "Welcome {{name}}"
  });
  assert.equal(result.subject, "Welcome Chris");
  assert.match(result.html, /<!doctype html>/i);
  assert.match(result.html, /role="presentation"/);
  assert.match(result.html, /Hello Chris/);
  assert.match(result.text, /Open account: https:\/\/www\.suncoast\.systems\/profile/);
  assert.deepEqual(result.warnings, []);
});

test("escapes parameter content and rejects script URLs", () => {
  const document = normalizeCommunicationDocument({
    version: 1,
    blocks: [
      { id: "heading", type: "heading", text: "Hello {{name}}" },
      { id: "button", type: "button", text: "Open", url: "javascript:alert(1)" }
    ]
  });
  assert.ok(document);
  const result = renderCommunicationDocument({
    channel: "email",
    document,
    parameters: { name: "<img src=x onerror=alert(1)>" },
    subject: "Test"
  });
  assert.doesNotMatch(result.html, /<img src=x/i);
  assert.match(result.html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(result.html, /javascript:/i);
});

test("reports SMS segment usage", () => {
  const document = normalizeCommunicationDocument({
    version: 1,
    blocks: [{ id: "body", type: "paragraph", text: "x".repeat(170) }]
  });
  assert.ok(document);
  const result = renderCommunicationDocument({ channel: "sms", document });
  assert.equal(result.character_count, 170);
  assert.equal(result.sms_segment_count, 2);
});

test("flags marketing email accessibility and unsubscribe gaps", () => {
  const document = normalizeCommunicationDocument({
    version: 1,
    blocks: [
      { id: "image", type: "image", url: "https://www.suncoast.systems/banner.png", alt: "" },
      { id: "button", type: "button", text: "Read more", url: "javascript:alert(1)" }
    ]
  });
  assert.ok(document);
  const result = renderCommunicationDocument({
    channel: "email",
    document,
    messageClass: "marketing",
    subject: "Newsletter"
  });
  assert.ok(result.warnings.some((warning) => warning.includes("alternative text")));
  assert.ok(result.warnings.some((warning) => warning.includes("destination URL")));
  assert.ok(result.warnings.some((warning) => warning.includes("{{unsubscribe_url}}")));
});
