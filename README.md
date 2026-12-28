# platform-notification-service

Internal API for platform communication requests.

This service is the intake boundary for notifications and general platform
communication. Callers submit an event/request, the service validates and
enriches it, persists the request in Directus, then publishes a normalized
message to Kafka for the NiFi communication flow.

## Flow

1. A platform service or app calls `POST /internal/notifications`.
2. The service validates the request shape and internal bearer auth.
3. If `app_id` or `organization_id` is present, the service loads app/org
   context from Directus.
4. If `notification_key` is present, the service loads the active template from
   Directus and renders subject/body/data/options from `parameters`.
5. The request and rendered message are stored in `platform_notification_requests`.
6. A normalized event is published to `platform.notifications.requested.v1`.
7. NiFi consumes the rendered event, performs additional validation/routing, and
   calls the delivery executor.
8. NiFi/executors call this service to update request status and write delivery
   attempts.

## API

- `GET /healthz`
- `GET /readyz`
- `GET /openapi.json`
- `POST /internal/notifications`
- `POST /internal/browser-subscriptions`
- `POST /internal/browser-subscriptions/browse`
- `POST /internal/browser-subscriptions/stats`
- `GET /internal/notifications/:id`
- `POST /internal/notifications/:id/status`
- `POST /internal/notifications/:id/delivery-attempts`

Example request:

```json
{
  "event_key": "platform.deployment.failed",
  "source": "platform-deploy-service",
  "severity": "error",
  "priority": "high",
  "app_id": "00000000-0000-0000-0000-000000000000",
  "notification_key": "platform.deploy.operation-step",
  "channels": ["in_app", "email"],
  "recipients": [
    {
      "type": "role",
      "id": "platform-admin"
    }
  ],
  "parameters": {
    "operation_id": "00000000-0000-0000-0000-000000000000",
    "operation_type": "redeploy",
    "step_key": "prod-deploy",
    "step_label": "Deploy production",
    "status": "failed",
    "message": "Deploy production failed."
  },
  "data": {},
  "metadata": {
    "correlation_source": "deployment"
  }
}
```

Browser subscription browse/stat tools are exposed through OpenAPI for GraphQL
action generation as `browseBrowserSubscriptions` and
`getBrowserSubscriptionStats`.

Browser-push user/email recipients may set
`data.browser_push_device_target` to `current_device`, `favorite_device`, or
`all_devices`. The default is `current_device`. `all_devices` resolves every
active, eligible subscription and publishes one delivery event per device.
The selected mode is persisted on the user's browser-subscription records.
New subscriptions inherit `all_devices`, so registering another device does
not silently remove it from future all-device delivery.

Example stats request:

```json
{
  "date_field": "last_seen_at",
  "date_start": "2026-08-05T00:00:00.000Z",
  "date_end": "2026-08-06T00:00:00.000Z",
  "bucket": "hour",
  "scan_limit": 5000
}
```

Example bounded browse request:

```json
{
  "name_prefix": "c",
  "status": "active",
  "persistent": true,
  "date_field": "last_seen_at",
  "date_start": "2026-08-05T00:00:00.000Z",
  "date_end": "2026-08-06T00:00:00.000Z",
  "limit": 50,
  "offset": 0
}
```

## Kafka Event

Default topic:

```text
platform.notifications.requested.v1
```

The published event includes:

- `schema_version`
- `notification_request_id`
- `event_key`
- `source`
- `severity`
- `priority`
- `organization_id`
- `app_id`
- `actor_user_id`
- `notification_key`
- `template_key`
- `locale`
- `subject`
- `body`
- `message`
- `parameters`
- `channels`
- `recipients`
- `data`
- `metadata`
- `context`
- `dedupe_key`
- `idempotency_key`
- `correlation_id`
- `scheduled_for`
- `expires_at`
- `requested_at`

## Expected Directus Collections

The service expects these managed collections to exist. The collection names are
configurable through environment variables.

`platform_notification_requests`:

- `id`
- `event_key`
- `source`
- `severity`
- `priority`
- `status`
- `organization_id`
- `app_id`
- `actor_user_id`
- `notification_key`
- `template_key`
- `locale`
- `subject_hint`
- `body_hint`
- `requested_channels_json`
- `recipients_json`
- `template_parameters_json`
- `rendered_message_json`
- `data_json`
- `metadata_json`
- `context_json`
- `dedupe_key`
- `idempotency_key`
- `correlation_id`
- `scheduled_for`
- `expires_at`
- `requested_at`
- `queued_at`
- `started_at`
- `finished_at`
- `queue_topic`
- `last_message`
- `error_message`
- `result_json`

`platform_notification_delivery_attempts`:

- `id`
- `notification_request_id`
- `channel`
- `provider_key`
- `recipient_json`
- `message_json`
- `status`
- `provider_message_id`
- `request_payload_json`
- `response_json`
- `error_message`
- `attempted_at`
- `finished_at`

`platform_notification_browser_subscriptions`:

- `id`
- `source`
- `browser_installation_id`
- `endpoint`
- `endpoint_hash`
- `expiration_time`
- `p256dh`
- `auth`
- `user_id`
- `user_email`
- `email_validation_id`
- `email_validation_status`
- `email_validation_checked_at`
- `email_validation_error`
- `user_phone`
- `organization_id`
- `app_id`
- `permission`
- `capabilities_json`
- `fallback_channels_json`
- `user_agent`
- `metadata_json`
- `status`
- `last_seen_at`

`user_email` is normalized by the service and may be registered by multiple browsers. `metadata_json.notification_link.display_name` remains display metadata and is not an identity key. Browser push becomes active immediately; the service submits a CRM external-contact signup that immediately queues the contact with `email_verified=false`, creates the linked email-verification request, and creates a durable `platform_email_validation_subscriptions` listener record. The service consumes `crm.email-validation.events.v1` and propagates terminal outcomes to every registered target without polling CRM. Email delivery associated with a browser-subscription notification is suppressed until at least one subscription for the normalized address has `email_validation_status=validated`; transactional verification emails and unrelated email-only notifications are not gated by browser-subscription state.

`platform_notification_templates`:

- `id`
- `notification_key`
- `name`
- `description`
- `status`
- `locale`
- `channels_json`
- `required_parameters_json`
- `sample_parameters_json`
- `subject_template`
- `title_template`
- `body_template`
- `text_template`
- `html_template`
- `preheader_template`
- `editor_document_json`
- `message_class`
- `template_version`
- `theme_id`
- `published_at`
- `data_template_json`
- `options_template_json`
- `assets_json`
- `stylesheets_json`
- `metadata_json`

`platform_notification_template_assets`:

- `id`
- `template_id`
- `notification_key`
- `asset_key`
- `asset_type`
- `status`
- `mime_type`
- `url`
- `directus_file`
- `content`
- `metadata_json`
- `sort`

The template preview endpoint compiles the same structured document used for
delivery into email-safe HTML, plain text, browser-push copy, and SMS copy. It
also reports accessibility, unsafe-link, unsubscribe, and SMS-segment warnings.
Raw legacy template fields remain supported for compatibility.

Requests with a future `scheduled_for` value are stored with `scheduled` status
and are claimed by a lease-based dispatcher only after that time. Failed queue
publication is retained as a failed request instead of being silently retried.
The campaign, sender-profile, theme, template-revision, and campaign-run
collections are configuration and durable history; campaign audience expansion
is intentionally not performed by this service yet.

Future collection set:

- `platform_notification_preferences`
- `platform_notification_suppression_entries`
- `platform_notification_rule_bindings`
- `platform_notification_channels`

## Configuration

Important environment variables:

- `DIRECTUS_BASE_URL`
- `CRM_API_URL`
- `CRM_EMAIL_VALIDATION_PURPOSE`
- `CRM_EMAIL_VALIDATION_EVENT_TOPIC`
- `CRM_EMAIL_VALIDATION_CONSUMER_GROUP`
- `DIRECTUS_TOKEN_VAULT_PATH`
- `BROWSER_PUSH_TRUSTED_DIRECTUS_CLIENT_KEYS`
- `BROWSER_PUSH_TRUSTED_DIRECTUS_CLIENT_TOKEN_VAULT_PREFIX`
- `BROWSER_SUBSCRIPTION_SEARCH_TRUSTED_DIRECTUS_CLIENT_KEYS`
- `BROWSER_SUBSCRIPTION_SEARCH_TRUSTED_DIRECTUS_CLIENT_TOKEN_VAULT_PREFIX`
- `NOTIFICATION_INTAKE_TRUSTED_CLIENT_KEYS`
- `NOTIFICATION_INTAKE_TRUSTED_CLIENT_TOKEN_VAULT_PREFIX`
- `NOTIFICATION_INTAKE_TRUSTED_DIRECTUS_CLIENT_KEYS`
- `NOTIFICATION_INTAKE_TRUSTED_DIRECTUS_CLIENT_TOKEN_VAULT_PREFIX`
- `BROWSER_SUBSCRIPTION_CLEANUP_ENABLED`
- `BROWSER_SUBSCRIPTION_CLEANUP_INTERVAL_MS`
- `BROWSER_SUBSCRIPTION_STALE_DAYS`
- `BROWSER_SUBSCRIPTION_CLEANUP_LIMIT`
- `INTERNAL_TOKEN_VAULT_PATH`
- `KAFKA_BROKERS`
- `KAFKA_USERNAME_VAULT_PATH`
- `KAFKA_PASSWORD_VAULT_PATH`
- `NOTIFICATION_REQUESTED_TOPIC`
- `NOTIFICATION_REQUEST_COLLECTION`
- `NOTIFICATION_DELIVERY_COLLECTION`
- `NOTIFICATION_BROWSER_SUBSCRIPTION_COLLECTION`
- `NOTIFICATION_TEMPLATE_COLLECTION`
- `NOTIFICATION_TEMPLATE_ASSET_COLLECTION`
- `NOTIFICATION_SCHEDULER_ENABLED`
- `NOTIFICATION_SCHEDULER_INTERVAL_MS`
- `NOTIFICATION_SCHEDULER_STARTUP_DELAY_MS`
- `NOTIFICATION_SCHEDULER_LIMIT`
- `NOTIFICATION_SCHEDULER_LEASE_SECONDS`

No provider tokens or credentials should be committed to this repo. Runtime
credentials are resolved from Vault.

## Local Build

```bash
npm install
npm run build
```

## License

Original work in this repository is licensed under the
[GNU Affero General Public License, version 3 only](LICENSE) (`AGPL-3.0-only`).
Third-party materials and files with separate license notices retain their own terms.
