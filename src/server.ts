import { feedbackAction, signalNativeFeedbackNotification, watchNativeDevices } from "./notifications/native-push.js";
import { accountAllowsNativePush } from "./notifications/directus.js";
import { signalFeedbackReplyNotification } from "./notifications/signal-feedback-reply.js";
import { signalResultNotification, type SignalResultChannel } from "./notifications/signal-result-action.js";
import { communityActivityNotification } from "./notifications/community-activity.js";
import express, { NextFunction, Request, Response } from "express";
import { randomUUID } from "node:crypto";
import helmet from "helmet";
import morgan from "morgan";
import rateLimit from "express-rate-limit";
import { ZodError } from "zod";
import { config } from "./config.js";
import { enforceInternalAuth } from "./auth/internal-auth.js";
import { directusHealth } from "./lib/directus.js";
import { accountDevicesConsumerReady, watchAccountNotificationDevices } from "./notifications/account-devices-consumer.js";
import { kafkaConsumerReady, kafkaReady, publishJsonBatch, runJsonConsumer } from "./lib/kafka.js";
import { asBoolean, asRecord, asString, JsonRecord, redactJsonRecord, truncate } from "./lib/json.js";
import { vaultValue } from "./lib/vault.js";
import { openApiSpec } from "./openapi.js";
import { crmVerificationEmailInput, crmVerificationRequested } from "./notifications/crm-verification-email.js";
import { signalPreviewEmailInput, signalPreviewEmailPaths } from "./notifications/signal-preview-email.js";
import { signalProductionWelcomeInput } from "./notifications/signal-production-welcome.js";
import {
  cleanupBrowserPushSubscriptions,
  applyEmailValidationEvent,
  updateBrowserPushSubscriptionCommunicationPreference,
  createDeliveryAttempt,
  createNotificationRequest,
  browseBrowserPushSubscriptions,
  browserSubscriptionInputNotificationLink,
  browserSubscriptionInputPersistent,
  browserSubscriptionNotificationLink,
  enrichNotificationRequest,
  findRequestByIdempotencyKey,
  listDeliveryAttemptsForRequest,
  getBrowserPushSubscriptionStats,
  getBrowserPushSubscription,
  getNotificationRequest,
  claimScheduledNotificationRequest,
  listDueScheduledNotificationRequests,
  recoverExpiredScheduledNotificationClaims,
  markRequestQueueFailed,
  markRequestQueued,
  markScheduledRequestDispatchFailed,
  patchBrowserPushSubscriptionLifecycle,
  patchNotificationStatus,
  reconcileNotificationRequests,
  resolveBrowserPushSubscriptionOwnership,
  searchBrowserPushSubscriptions,
  setBrowserPushSubscriptionRouting,
  setPreferredBrowserPushSubscription,
  upsertBrowserPushSubscription,
  previewNotificationTemplate
} from "./notifications/directus.js";
import {
  parseBrowserSubscriptionCleanup,
  parseBrowserSubscriptionDelete,
  parseBrowserSubscriptionBrowse,
  parseBrowserSubscriptionLifecyclePatch,
  parseBrowserSubscriptionPreference,
  parseBrowserSubscriptionRouting,
  parseBrowserSubscriptionSearch,
  parseBrowserSubscriptionStats,
  parseBrowserSubscription,
  parseDeliveryAttempt,
  parseNotificationRequestReconcile,
  parseNotificationRequest,
  parseNotificationTemplatePreview,
  parseNotificationStatusPatch
} from "./notifications/validation.js";
import {
  NotificationContext,
  NotificationChannel,
  NotificationDeliveryAttemptRecord,
  NotificationRecipientHint,
  BrowserPushSubscriptionInput,
  BrowserPushSubscriptionRecord,
  NotificationRequestInput,
  NotificationRequestRecord
} from "./notifications/types.js";

const app = express();
app.set("trust proxy", config.trustProxyHops);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "2mb" }));
app.use(morgan("combined"));
app.use(rateLimit({
  windowMs: config.rateWindowMs,
  limit: config.rateMax,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  skip: (req) =>
    req.path === "/healthz"
    || req.path === "/readyz"
    || req.path === "/openapi.json"
    || req.path.startsWith("/internal/")
}));

function browserSubscriptionResponse(
  subscription: BrowserPushSubscriptionRecord,
  input: BrowserPushSubscriptionInput,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  const notificationLink = browserSubscriptionNotificationLink(subscription);
  return {
    ok: true,
    browser_subscription_id: subscription.id || null,
    browser_installation_id: subscription.browser_installation_id || input.browser_installation_id || null,
    status: subscription.status,
    permission: subscription.permission || input.permission,
    routine_notifications_enabled: subscription.routine_notifications_enabled !== false,
    fallback_channels: subscription.fallback_channels_json || input.fallback_channels,
    email_validation_id: subscription.email_validation_id || null,
    email_validation_status: subscription.email_validation_status || null,
    email_validation_checked_at: subscription.email_validation_checked_at || null,
    email_validation_error: subscription.email_validation_error || null,
    notification_link: notificationLink,
    notification_link_persisted: Boolean(
      notificationLink &&
      notificationLink.persistent === browserSubscriptionInputPersistent(input) &&
      asString(notificationLink.display_name) === asString(browserSubscriptionInputNotificationLink(input)?.display_name)
    ),
    last_seen_at: subscription.last_seen_at || null,
    date_updated: subscription.date_updated || null,
    ...extra
  };
}

async function runEmailValidationEventListener(): Promise<void> {
  if (!config.kafkaEnabled) {
    console.log("[platform-notification-service] CRM email validation listener disabled because Kafka is disabled");
    return;
  }
  while (true) {
    try {
      await runJsonConsumer(
        config.crmEmailValidationEventTopic,
        config.crmEmailValidationConsumerGroup,
        async (event) => {
          if (event.type === crmVerificationRequested) {
            const input = crmVerificationEmailInput(event);
            try {
              if (input) await queueNotificationInput(input, config.notificationSchedulerEnabled);
            } catch {
              throw new Error("CRM email verification notification could not be queued");
            }
            return;
          }
          const updated = await applyEmailValidationEvent(event);
          console.log(`[platform-notification-service] applied CRM email validation event validation_id=${asString(event.validationId || event.validation_id)} targets=${updated}`);
        }
      );
    } catch (error) {
      console.error(`[platform-notification-service] CRM email validation listener failed: ${error instanceof Error ? truncate(error.message, 1000) : "unknown error"}`);
      await wait(30_000);
    }
  }
}

void runEmailValidationEventListener();
void watchAccountNotificationDevices();
if (config.kafkaEnabled) {
  void watchNativeDevices("preview");
  void watchNativeDevices("production");
}

async function runCommunityActivityListener(): Promise<void> {
  if (!config.kafkaEnabled || !config.communityActivityAdminEmail) return;
  if (!config.notificationSchedulerEnabled) {
    console.error("[platform-notification-service] Community notifications require the notification scheduler");
    return;
  }
  while (true) {
    try {
      await runJsonConsumer(
        config.communityActivityTopic,
        config.communityActivityConsumerGroup,
        async (event) => {
          const input = communityActivityNotification(event, {
            email: config.communityActivityAdminEmail,
            productionSiteEnabled: config.communityActivityProductionSiteEnabled
          });
          if (!input) {
            console.warn("[platform-notification-service] discarded invalid Community activity event");
            return;
          }
          if (feedbackAction(event)) {
            const email = config.communityActivityAdminEmail;
            const native = await signalNativeFeedbackNotification(event, email, await accountAllowsNativePush(email));
            if (native) await queueNotificationInput(native, true);
          }
          try {
            await queueNotificationInput(input);
          } catch (error) {
            // A missing browser should not block an already queued native delivery.
            if (!feedbackAction(event) || (error as { status?: number } | null)?.status !== 404) throw error;
          }
        },
        { fromBeginning: true, skipInvalidJson: true }
      );
    } catch (error) {
      if ((error as { status?: number } | null)?.status === 404) {
        console.warn("[platform-notification-service] Community activity waiting for an eligible favorite browser");
      } else {
        console.error("[platform-notification-service] Community activity intake failed; retrying");
      }
      await wait(30_000);
    }
  }
}

void runCommunityActivityListener();

async function runSignalResultListener(channel: SignalResultChannel, origin: string): Promise<void> {
  if (!config.kafkaEnabled || !config.notificationSchedulerEnabled) {
    console.error("[platform-notification-service] Signal Result actions require Kafka and the notification scheduler");
    return;
  }
  while (true) {
    try {
      await runJsonConsumer(`signal.${channel}.result-actions.notifications.v1`, `platform-notification-signal-${channel}-result-actions-v1`, async (event) => {
        const input = signalResultNotification(event, channel, origin);
        if (!input) return;
        try {
          await queueNotificationInput(input, true);
        } catch (error) {
          if ((error as { status?: number } | null)?.status === 404) {
            console.warn("[platform-notification-service] Signal Result actions found no eligible browser in its release channel");
            return;
          }
          throw new Error("Signal Result actions notification could not be queued");
        }
      }, { fromBeginning: true, skipInvalidJson: true });
    } catch {
      console.error("[platform-notification-service] Signal Result actions consumer will retry");
      await wait(30_000);
    }
  }
}
async function runSignalFeedbackReplyListener(channel: SignalResultChannel, origin: string): Promise<void> {
  if (!config.kafkaEnabled || !config.notificationSchedulerEnabled) return;
  while (true) {
    try {
      await runJsonConsumer(
        `signal.${channel}.feedback.reply-notifications.v1`,
        `platform-notification-signal-${channel}-feedback-reply-v1`,
        async (event) => {
          const input = signalFeedbackReplyNotification(event, channel, origin);
          if (!input) return;
          try {
            await queueNotificationInput(input, true);
          } catch (error) {
            if ((error as { status?: number } | null)?.status === 404) {
              console.warn("[platform-notification-service] Signal feedback reply has no eligible browser in its release channel");
              return;
            }
            throw new Error("Signal feedback reply notification could not be queued");
          }
        },
        { fromBeginning: true, skipInvalidJson: true }
      );
    } catch {
      console.error("[platform-notification-service] Signal feedback reply consumer will retry");
      await wait(30_000);
    }
  }
}

const signalResultOrigins = [
  ["preview", process.env.SIGNAL_RESULT_ACTIONS_PREVIEW_ORIGIN],
  ["production", process.env.SIGNAL_RESULT_ACTIONS_PRODUCTION_ORIGIN],
] as const;
for (const [channel, origin] of signalResultOrigins) {
  if (origin) {
    const parsed = URL.parse(origin);
    const matches = signalResultOrigins.filter(([, value]) => value && URL.parse(value)?.origin === parsed?.origin);
    if (parsed?.protocol === "https:" && matches.length === 1) {
      void runSignalResultListener(channel, parsed.origin);
      void runSignalFeedbackReplyListener(channel, parsed.origin);
    } else {
      console.error("[platform-notification-service] Signal Result actions requires a distinct HTTPS origin", channel);
    }
  }
}


function notificationQueuedPayload(recordId: string | null | undefined, duplicate: boolean, status: string, correlationId?: string | null) {
  return {
    ok: true,
    duplicate,
    notification_request_id: recordId || null,
    status,
    correlation_id: correlationId || null,
    queue_topic: config.notificationRequestedTopic
  };
}

type NotificationQueueResult = {
  record_id?: string | null;
  duplicate: boolean;
  status: string;
  correlation_id?: string | null;
};

function isNotificationRequestIdempotencyConflict(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const message = error.message.toLowerCase();
  return message.includes(config.notificationRequestCollection.toLowerCase())
    && message.includes("idempotency_key")
    && (message.includes("unique") || message.includes("duplicate"));
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function findRequestByIdempotencyKeyWithRetry(source: string, idempotencyKey: string) {
  const delays = [0, 100, 250, 500, 1000, 2000, 5000];
  for (const delay of delays) {
    if (delay > 0) {
      await wait(delay);
    }
    const existing = await findRequestByIdempotencyKey(source, idempotencyKey);
    if (existing) {
      return existing;
    }
  }
  return null;
}

function duplicateQueueResult(existing: Awaited<ReturnType<typeof findRequestByIdempotencyKey>>): NotificationQueueResult | null {
  if (!existing) {
    return null;
  }
  return {
    record_id: existing.id,
    duplicate: true,
    status: existing.status,
    correlation_id: existing.correlation_id
  };
}

function notificationEventPayload(
  requestRecord: NotificationRequestRecord,
  input: NotificationRequestInput,
  context: NotificationContext
): JsonRecord {
  const message = asRecord(input.message) ?? {};
  return {
    schema_version: 1,
    notification_request_id: requestRecord.id,
    event_key: input.event_key,
    source: input.source,
    severity: input.severity,
    priority: input.priority,
    organization_id: input.organization_id || null,
    app_id: input.app_id || null,
    actor_user_id: input.actor_user_id || null,
    notification_key: input.notification_key || input.template_key || null,
    template_key: input.template_key || input.notification_key || null,
    locale: input.locale || null,
    subject: typeof message.subject === "string" ? message.subject : input.subject || null,
    body: typeof message.body === "string" ? message.body : input.body || null,
    message: input.message ? redactJsonRecord(input.message as unknown as JsonRecord) : null,
    channels: input.channels,
    recipients: input.recipients,
    parameters: redactJsonRecord(input.parameters),
    data: redactJsonRecord(input.data),
    metadata: redactJsonRecord(input.metadata),
    context,
    dedupe_key: input.dedupe_key || null,
    idempotency_key: input.idempotency_key || null,
    correlation_id: input.correlation_id,
    scheduled_for: input.scheduled_for || null,
    expires_at: input.expires_at || null,
    requested_at: requestRecord.requested_at || new Date().toISOString()
  };
}

async function publishNotificationRequest(
  requestRecord: NotificationRequestRecord,
  input: NotificationRequestInput,
  context: NotificationContext
): Promise<void> {
  const eventPayload = notificationEventPayload(requestRecord, input, context);
  const recipientCount = input.recipients.length;
  const deliveryEventPayloads = recipientCount > 0
    ? input.recipients.map((recipient, index) => ({
        ...eventPayload,
        channels: recipient.channels?.length ? recipient.channels : input.channels,
        recipients: [recipient],
        delivery_recipient_index: index,
        delivery_recipient_count: recipientCount
      }))
    : [eventPayload];
  await publishJsonBatch(
    config.notificationRequestedTopic,
    deliveryEventPayloads.map((payload) => ({ key: requestRecord.id, payload }))
  );
  await markRequestQueued(requestRecord.id);
}

async function queueNotificationInput(parsedInput: NotificationRequestInput, scheduleImmediately = false): Promise<NotificationQueueResult> {
  if (parsedInput.idempotency_key) {
    const existing = await findRequestByIdempotencyKey(parsedInput.source, parsedInput.idempotency_key);
    const duplicate = duplicateQueueResult(existing);
    if (duplicate) {
      return duplicate;
    }
  }

  const { input, context } = await enrichNotificationRequest(parsedInput);
  if (input.idempotency_key) {
    const existing = await findRequestByIdempotencyKey(input.source, input.idempotency_key);
    const duplicate = duplicateQueueResult(existing);
    if (duplicate) {
      return duplicate;
    }
  }

  let requestRecord;
  try {
    requestRecord = await createNotificationRequest(input, context, scheduleImmediately);
  } catch (error) {
    if (input.idempotency_key && isNotificationRequestIdempotencyConflict(error)) {
      const existing = await findRequestByIdempotencyKeyWithRetry(input.source, input.idempotency_key);
      const duplicate = duplicateQueueResult(existing);
      if (duplicate) {
        return duplicate;
      }
      return {
        record_id: null,
        duplicate: true,
        status: "queued",
        correlation_id: input.correlation_id
      };
    }
    throw error;
  }
  if (requestRecord.status === "scheduled") {
    return {
      record_id: requestRecord.id,
      duplicate: false,
      status: "scheduled",
      correlation_id: input.correlation_id
    };
  }

  try {
    await publishNotificationRequest(requestRecord, input, context);
  } catch (error) {
    await markRequestQueueFailed(requestRecord.id, error);
    throw error;
  }

  return {
    record_id: requestRecord.id,
    duplicate: false,
    status: "queued",
    correlation_id: input.correlation_id
  };
}

async function queueNotification(req: Request, res: Response): Promise<void> {
  await enforceInternalAuth(req);
  const parsed = parseNotificationRequest(req.body);
  const browserInstallationId = asString(req.header("x-suncoast-browser-id") || req.header("x-browser-id"));
  const result = await queueNotificationInput({
    ...parsed,
    browser_installation_id: parsed.browser_installation_id || browserInstallationId || undefined
  });
  res.status(result.duplicate ? 200 : 202).json(
    notificationQueuedPayload(result.record_id, result.duplicate, result.status, result.correlation_id)
  );
}

async function resolveBrowserPushPublicKey(): Promise<string> {
  if (config.browserPushVapidPublicKey.trim()) {
    return config.browserPushVapidPublicKey.trim();
  }
  const publicKey = await vaultValue(config.browserPushVapidVaultPath, config.browserPushVapidPublicKeyVaultKey);
  if (!publicKey) {
    throw Object.assign(new Error("Browser push VAPID public key is not configured."), { status: 503 });
  }
  return publicKey;
}

let browserSubscriptionCleanupRunning = false;

async function runBrowserSubscriptionCleanup(trigger: string): Promise<boolean> {
  if (browserSubscriptionCleanupRunning) {
    console.warn(`[platform-notification-service] browser subscription cleanup skipped; previous run is still active trigger=${trigger}`);
    return false;
  }
  browserSubscriptionCleanupRunning = true;
  try {
    const summary = await cleanupBrowserPushSubscriptions({
      stale_days: config.browserSubscriptionStaleDays,
      limit: config.browserSubscriptionCleanupLimit
    });
    console.log(`[platform-notification-service] browser subscription cleanup trigger=${trigger} expired=${summary.expired} stale=${summary.stale} superseded=${summary.superseded} stale_days=${summary.stale_days} limit=${summary.limit}`);
    return true;
  } catch (error) {
    console.error(`[platform-notification-service] browser subscription cleanup failed trigger=${trigger}: ${error instanceof Error ? truncate(error.message, 1000) : "unknown error"}`);
    return false;
  } finally {
    browserSubscriptionCleanupRunning = false;
  }
}

type StartupRetryOptions = {
  name: string;
  initialDelayMs: number;
  retryIntervalMs: number;
  maxAttempts: number;
  run: (trigger: string) => Promise<boolean>;
};

function scheduleStartupRetry(options: StartupRetryOptions): void {
  let attempt = 0;
  const runAttempt = (): void => {
    attempt += 1;
    const trigger = attempt === 1 ? "startup" : `startup-retry-${attempt}`;
    void options.run(trigger).then((ok) => {
      if (ok) {
        if (attempt > 1) {
          console.log(`[platform-notification-service] ${options.name} startup succeeded after ${attempt} attempts`);
        }
        return;
      }
      if (attempt >= options.maxAttempts) {
        console.error(`[platform-notification-service] ${options.name} startup retries exhausted attempts=${attempt} retry_interval_ms=${options.retryIntervalMs}`);
        return;
      }
      const retryTimer = setTimeout(runAttempt, options.retryIntervalMs);
      retryTimer.unref?.();
    });
  };
  const startupTimer = setTimeout(runAttempt, options.initialDelayMs);
  startupTimer.unref?.();
}

function scheduleBrowserSubscriptionCleanup(): void {
  if (!config.browserSubscriptionCleanupEnabled) {
    console.log("[platform-notification-service] browser subscription cleanup is disabled.");
    return;
  }

  scheduleStartupRetry({
    name: "browser subscription cleanup",
    initialDelayMs: config.browserSubscriptionCleanupStartupDelayMs,
    retryIntervalMs: config.browserSubscriptionCleanupStartupRetryIntervalMs,
    maxAttempts: config.browserSubscriptionCleanupStartupMaxAttempts,
    run: runBrowserSubscriptionCleanup
  });
  const intervalTimer = setInterval(() => {
    void runBrowserSubscriptionCleanup("interval");
  }, config.browserSubscriptionCleanupIntervalMs);
  intervalTimer.unref?.();
}

let notificationRequestReconcileRunning = false;

async function runNotificationRequestReconcile(trigger: string): Promise<boolean> {
  if (notificationRequestReconcileRunning) {
    console.warn(`[platform-notification-service] notification request reconcile skipped; previous run is still active trigger=${trigger}`);
    return false;
  }
  notificationRequestReconcileRunning = true;
  try {
    const summary = await reconcileNotificationRequests({
      queued_timeout_minutes: config.notificationRequestQueuedTimeoutMinutes,
      processing_timeout_minutes: config.notificationRequestProcessingTimeoutMinutes,
      limit: config.notificationRequestReconcileLimit
    });
    console.log(`[platform-notification-service] notification request reconcile trigger=${trigger} expired=${summary.expired} queued_timed_out=${summary.queued_timed_out} processing_timed_out=${summary.processing_timed_out} updated=${summary.updated} scanned=${summary.scanned} limit=${summary.limit}`);
    return true;
  } catch (error) {
    console.error(`[platform-notification-service] notification request reconcile failed trigger=${trigger}: ${error instanceof Error ? truncate(error.message, 1000) : "unknown error"}`);
    return false;
  } finally {
    notificationRequestReconcileRunning = false;
  }
}

function scheduleNotificationRequestReconcile(): void {
  if (!config.notificationRequestReconcileEnabled) {
    console.log("[platform-notification-service] notification request reconcile is disabled.");
    return;
  }

  scheduleStartupRetry({
    name: "notification request reconcile",
    initialDelayMs: config.notificationRequestReconcileStartupDelayMs,
    retryIntervalMs: config.notificationRequestReconcileStartupRetryIntervalMs,
    maxAttempts: config.notificationRequestReconcileStartupMaxAttempts,
    run: runNotificationRequestReconcile
  });
  const intervalTimer = setInterval(() => {
    void runNotificationRequestReconcile("interval");
  }, config.notificationRequestReconcileIntervalMs);
  intervalTimer.unref?.();
}

function relationId(value: unknown): string | undefined {
  const direct = asString(value);
  if (direct) return direct;
  const record = asRecord(value);
  return asString(record?.id) || undefined;
}

function scheduledRecordInput(record: NotificationRequestRecord): NotificationRequestInput {
  const severity = ["debug", "info", "success", "warning", "error", "critical"].includes(asString(record.severity))
    ? asString(record.severity) as NotificationRequestInput["severity"]
    : "info";
  const priority = ["low", "normal", "high", "urgent"].includes(asString(record.priority))
    ? asString(record.priority) as NotificationRequestInput["priority"]
    : "normal";
  return {
    event_key: record.event_key,
    source: record.source,
    severity,
    priority,
    organization_id: relationId(record.organization_id),
    app_id: relationId(record.app_id),
    actor_user_id: asString(record.actor_user_id) || undefined,
    notification_key: asString(record.notification_key) || undefined,
    template_key: asString(record.template_key) || undefined,
    locale: asString(record.locale) || undefined,
    channels: record.requested_channels_json ?? [],
    recipients: record.recipients_json ?? [],
    parameters: asRecord(record.template_parameters_json) ?? {},
    message: asRecord(record.rendered_message_json) as NotificationRequestInput["message"],
    data: asRecord(record.data_json) ?? {},
    metadata: asRecord(record.metadata_json) ?? {},
    dedupe_key: asString(record.dedupe_key) || undefined,
    idempotency_key: asString(record.idempotency_key) || undefined,
    correlation_id: asString(record.correlation_id) || randomUUID(),
    scheduled_for: asString(record.scheduled_for) || undefined,
    expires_at: asString(record.expires_at) || undefined
  };
}

let notificationSchedulerRunning = false;

async function dispatchDueNotifications(trigger: string): Promise<{ scanned: number; claimed: number; queued: number; failed: number }> {
  if (notificationSchedulerRunning) return { scanned: 0, claimed: 0, queued: 0, failed: 0 };
  notificationSchedulerRunning = true;
  const summary = { scanned: 0, claimed: 0, queued: 0, failed: 0 };
  try {
    const recovered = await recoverExpiredScheduledNotificationClaims();
    const candidates = await listDueScheduledNotificationRequests(config.notificationSchedulerLimit);
    summary.scanned = candidates.length;
    for (const candidate of candidates) {
      const leaseId = randomUUID();
      const claimed = await claimScheduledNotificationRequest(
        candidate.id,
        leaseId,
        config.notificationSchedulerLeaseSeconds,
        Number(candidate.dispatch_attempts) || 0
      );
      if (!claimed) continue;
      summary.claimed += 1;
      try {
        const input = scheduledRecordInput(claimed);
        const context = (asRecord(claimed.context_json) ?? {}) as NotificationContext;
        await publishNotificationRequest(claimed, input, context);
        summary.queued += 1;
      } catch (error) {
        summary.failed += 1;
        await markScheduledRequestDispatchFailed(claimed.id, error);
      }
    }
    if (summary.scanned || trigger !== "interval") {
      console.log(`[platform-notification-service] scheduled dispatch trigger=${trigger} recovered=${recovered} scanned=${summary.scanned} claimed=${summary.claimed} queued=${summary.queued} failed=${summary.failed}`);
    }
    return summary;
  } finally {
    notificationSchedulerRunning = false;
  }
}

function runScheduledNotificationDispatcher(trigger: "startup" | "interval"): void {
  void dispatchDueNotifications(trigger).catch(() => {
    console.error(`[platform-notification-service] scheduled dispatch trigger=${trigger} failed; retrying on the next interval.`);
  });
}

function scheduleNotificationDispatcher(): void {
  if (!config.notificationSchedulerEnabled) {
    console.log("[platform-notification-service] scheduled notification dispatcher is disabled.");
    return;
  }
  const startupTimer = setTimeout(() => {
    runScheduledNotificationDispatcher("startup");
  }, config.notificationSchedulerStartupDelayMs);
  startupTimer.unref?.();
  const intervalTimer = setInterval(() => {
    runScheduledNotificationDispatcher("interval");
  }, config.notificationSchedulerIntervalMs);
  intervalTimer.unref?.();
}

const NOTIFICATION_CANARY_CHANNELS: NotificationChannel[] = ["browser_push", "email", "sms", "mobile_push", "voice", "webhook", "in_app"];
const NOTIFICATION_TERMINAL_STATUSES = new Set(["sent", "partially_sent", "failed", "canceled"]);

function parseCanaryChannel(value: unknown): NotificationChannel {
  const channel = asString(value, "browser_push").replace(/-/g, "_") as NotificationChannel;
  if (!NOTIFICATION_CANARY_CHANNELS.includes(channel)) {
    throw Object.assign(new Error(`Unsupported notification canary channel '${channel}'.`), { status: 422 });
  }
  return channel;
}

function notificationCanaryTemplateKey(channel: NotificationChannel): string {
  return `platform.notification.canary.${channel.replace(/_/g, "-")}`;
}

function canaryRecipient(channel: NotificationChannel, body: JsonRecord): NotificationRecipientHint {
  const configured = asRecord(body.recipient);
  if (configured) {
    return configured as NotificationRecipientHint;
  }

  const recipientAddress = asString(body.recipient_address) || asString(body.address);
  if (channel === "email") {
    return {
      type: "email",
      address: recipientAddress || "runtime-canary@example.invalid",
      channels: [channel],
      data: { notification_canary: true }
    };
  }
  if (channel === "browser_push") {
    return {
      type: "browser_subscription",
      id: asString(body.browser_subscription_id) || "runtime-canary-browser-subscription",
      channels: [channel],
      data: {
        notification_canary: true,
        browser_subscription_id: asString(body.browser_subscription_id) || "runtime-canary-browser-subscription"
      }
    };
  }
  if (channel === "sms" || channel === "voice") {
    return {
      type: "phone",
      address: recipientAddress || "+15555550100",
      channels: [channel],
      data: { notification_canary: true }
    };
  }
  if (channel === "webhook") {
    return {
      type: "webhook",
      address: recipientAddress || "https://runtime-canary.invalid/notifications",
      channels: [channel],
      data: { notification_canary: true }
    };
  }
  if (channel === "mobile_push") {
    return {
      type: "user",
      id: asString(body.user_id) || "runtime-canary-mobile-user",
      channels: [channel],
      data: { notification_canary: true, mobile_installation_id: "runtime-canary-mobile-installation" }
    };
  }
  return {
    type: "topic",
    id: asString(body.topic) || "runtime-canary",
    channels: [channel],
    data: { notification_canary: true }
  };
}

function buildNotificationCanaryInput(body: JsonRecord): { channel: NotificationChannel; dryRun: boolean; input: NotificationRequestInput } {
  const channel = parseCanaryChannel(body.channel);
  const dryRun = Object.hasOwn(body, "dry_run")
    ? asBoolean(body.dry_run, true)
    : !asBoolean(body.send, false);
  const now = new Date().toISOString();
  const correlationId = asString(body.correlation_id) || `runtime-notification-canary:${channel}:${randomUUID()}`;
  const parameters = {
    channel,
    channel_label: channel.replace(/_/g, " "),
    correlation_id: correlationId,
    dry_run: dryRun,
    requested_at: now,
    ...(asRecord(body.parameters) ?? {})
  };
  const metadata = {
    ...(asRecord(body.metadata) ?? {}),
    runtime_canary: {
      enabled: true,
      channel,
      dry_run: dryRun
    },
    dry_run: dryRun,
    source: "runtime-status-canary",
    purpose: "notification_nifi_flow_canary"
  };
  return {
    channel,
    dryRun,
    input: {
      event_key: asString(body.event_key) || `platform.notification.canary.${channel}`,
      source: asString(body.source, "runtime-status-canary"),
      severity: "info",
      priority: "normal",
      notification_key: asString(body.notification_key) || notificationCanaryTemplateKey(channel),
      channels: [channel],
      recipients: [canaryRecipient(channel, body)],
      parameters,
      data: {
        notification_canary: true,
        channel,
        dry_run: dryRun,
        requested_at: now,
        ...(asRecord(body.data) ?? {})
      },
      metadata,
      correlation_id: correlationId,
      idempotency_key: asString(body.idempotency_key) || undefined
    }
  };
}

function deliveryAttemptObservedDryRun(attempt: NotificationDeliveryAttemptRecord): boolean {
  const response = asRecord(attempt.response_json) ?? {};
  const executorResponse = asRecord(response.executor_response) ?? {};
  return asString(response.mode).toLowerCase() === "dry_run"
    || asString(executorResponse.mode).toLowerCase() === "dry_run"
    || asBoolean(response.dry_run)
    || asBoolean(executorResponse.dry_run);
}

function summarizeCanaryAttempt(attempt: NotificationDeliveryAttemptRecord): JsonRecord {
  return {
    id: attempt.id,
    channel: attempt.channel,
    provider_key: attempt.provider_key || null,
    status: attempt.status,
    provider_message_id: attempt.provider_message_id || null,
    dry_run_observed: deliveryAttemptObservedDryRun(attempt),
    error_message: attempt.error_message || null,
    attempted_at: attempt.attempted_at || null,
    finished_at: attempt.finished_at || null,
    response_json: attempt.response_json ?? {}
  };
}

async function waitForNotificationCanaryResult(
  requestId: string,
  channel: NotificationChannel,
  dryRun: boolean,
  timeoutMs: number,
  pollIntervalMs: number
): Promise<JsonRecord & { ok: boolean; http_status: number }> {
  const started = Date.now();
  let requestRecord: NotificationRequestRecord | null = null;
  let attempts: NotificationDeliveryAttemptRecord[] = [];
  let pollCount = 0;

  do {
    pollCount += 1;
    requestRecord = await getNotificationRequest(requestId);
    attempts = await listDeliveryAttemptsForRequest(requestId);
    if (NOTIFICATION_TERMINAL_STATUSES.has(asString(requestRecord.status))) {
      break;
    }
    await wait(pollIntervalMs);
  } while (Date.now() - started < timeoutMs);

  const elapsedMs = Date.now() - started;
  const channelAttempts = attempts.filter((attempt) => attempt.channel === channel);
  const sentAttempt = channelAttempts.find((attempt) => attempt.status === "sent");
  const terminalStatus = asString(requestRecord?.status);
  const terminal = NOTIFICATION_TERMINAL_STATUSES.has(terminalStatus);
  const dryRunObserved = !dryRun || channelAttempts.some(deliveryAttemptObservedDryRun);
  const ok = terminal
    && (terminalStatus === "sent" || terminalStatus === "partially_sent")
    && Boolean(sentAttempt)
    && dryRunObserved;

  return {
    ok,
    http_status: ok ? 200 : terminal ? 503 : 504,
    notification_request_id: requestId,
    channel,
    dry_run: dryRun,
    dry_run_observed: dryRunObserved,
    elapsed_ms: elapsedMs,
    poll_count: pollCount,
    terminal,
    status: terminalStatus || "unknown",
    last_message: requestRecord?.last_message || null,
    error_message: requestRecord?.error_message || null,
    queued_at: requestRecord?.queued_at || null,
    started_at: requestRecord?.started_at || null,
    finished_at: requestRecord?.finished_at || null,
    delivery_attempt_count: attempts.length,
    channel_delivery_attempt_count: channelAttempts.length,
    delivery_attempts: channelAttempts.map(summarizeCanaryAttempt),
    reason: ok
      ? "notification_canary_succeeded"
      : !terminal
        ? "notification_canary_timed_out"
        : !sentAttempt
          ? "notification_canary_missing_sent_delivery_attempt"
          : "notification_canary_dry_run_not_observed"
  };
}

async function runNotificationCanary(req: Request, res: Response): Promise<void> {
  await enforceInternalAuth(req);
  const body = asRecord(req.body) ?? {};
  const { channel, dryRun, input } = buildNotificationCanaryInput(body);
  const timeoutMs = Math.max(1000, Math.min(120_000, Number(body.timeout_ms) || 45_000));
  const pollIntervalMs = Math.max(250, Math.min(5000, Number(body.poll_interval_ms) || 1000));
  const queued = await queueNotificationInput(input);
  if (!queued.record_id) {
    res.status(200).json({
      ...notificationQueuedPayload(null, queued.duplicate, queued.status, queued.correlation_id),
      channel,
      dry_run: dryRun,
      terminal: false,
      delivery_attempt_count: 0,
      channel_delivery_attempt_count: 0,
      delivery_attempts: [],
      reason: "notification_canary_duplicate_request_not_readable_yet"
    });
    return;
  }
  const result = await waitForNotificationCanaryResult(queued.record_id, channel, dryRun, timeoutMs, pollIntervalMs);
  res.status(result.http_status).json({
    ...result,
    duplicate: queued.duplicate,
    correlation_id: input.correlation_id,
    notification_key: input.notification_key || null
  });
}

app.get("/healthz", (_req, res) => {
  res.status(200).json({ ok: true, service: "platform-notification-service", version: "1.0.0" });
});

app.get("/readyz", async (_req, res) => {
  const dependencies: Record<string, unknown> = {};
  const directus = await directusHealth();
  dependencies.directus = directus;
  const kafka = await kafkaReady();
  dependencies.kafka = kafka;
  dependencies.account_notification_devices = accountDevicesConsumerReady();
  const emailValidationConsumer = kafkaConsumerReady();
  dependencies.email_validation_consumer = emailValidationConsumer;
  dependencies.community_activity_consumer = kafkaConsumerReady(
    config.communityActivityConsumerGroup, Boolean(config.communityActivityAdminEmail)
  );
  const ok = directus.ok && kafka.ok && emailValidationConsumer.ok;
  res.status(ok ? 200 : 503).json({
    ok,
    service: "platform-notification-service",
    notification_requested_topic: config.notificationRequestedTopic,
    dependencies
  });
});

app.get("/openapi.json", (_req, res) => {
  res.status(200).json(openApiSpec);
});

app.post("/internal/notifications", async (req, res, next) => {
  try {
    await queueNotification(req, res);
  } catch (error) {
    next(error);
  }
});

app.post("/internal/templates/preview", async (req, res, next) => {
  try {
    await enforceInternalAuth(req);
    const input = parseNotificationTemplatePreview(req.body);
    res.status(200).json({ ok: true, preview: previewNotificationTemplate(input) });
  } catch (error) {
    next(error);
  }
});

app.post("/internal/notifications/dispatch-due", async (req, res, next) => {
  try {
    await enforceInternalAuth(req);
    const summary = await dispatchDueNotifications("manual");
    res.status(200).json({ ok: true, ...summary });
  } catch (error) {
    next(error);
  }
});

app.post("/internal/canaries/notifications", async (req, res, next) => {
  try {
    await runNotificationCanary(req, res);
  } catch (error) {
    next(error);
  }
});

app.post("/internal/notifications/reconcile-stale", async (req, res, next) => {
  try {
    await enforceInternalAuth(req);
    const input = parseNotificationRequestReconcile(req.body);
    const summary = await reconcileNotificationRequests(input);
    res.status(200).json({ ok: true, ...summary });
  } catch (error) {
    next(error);
  }
});

app.post("/internal/browser-subscriptions", async (req, res, next) => {
  try {
    await enforceInternalAuth(req);
    const input = parseBrowserSubscription(req.body);
    const subscription = await upsertBrowserPushSubscription(input);
    res.status(200).json(browserSubscriptionResponse(subscription, input));
  } catch (error) {
    next(error);
  }
});

app.post("/internal/browser-subscriptions/reconcile", async (req, res, next) => {
  try {
    await enforceInternalAuth(req);
    const input = parseBrowserSubscription(req.body);
    if (
      !input.browser_subscription_id
      || !input.browser_installation_id
      || !input.browser_subscription_client_secret
    ) {
      throw Object.assign(new Error("Browser subscription identity and ownership proof are required."), { status: 403 });
    }
    const current = await resolveBrowserPushSubscriptionOwnership({
      browser_subscription_id: input.browser_subscription_id,
      browser_installation_id: input.browser_installation_id,
      browser_subscription_client_secret: input.browser_subscription_client_secret,
      routine_notifications_enabled: false
    });
    if (current.status === "disabled" || current.status === "expired") {
      res.status(200).json(browserSubscriptionResponse(current, input, {
        renewal_required: true,
        recreation_required: false
      }));
      return;
    }
    if (
      current.status !== "active"
      || current.permission !== "granted"
      || !browserSubscriptionNotificationLink(current)
    ) {
      res.status(200).json(browserSubscriptionResponse(current, input, {
        renewal_required: false,
        recreation_required: true
      }));
      return;
    }
    const subscription = await upsertBrowserPushSubscription(input);
    res.status(200).json(browserSubscriptionResponse(subscription, input, {
      renewal_required: false,
      recreation_required: false
    }));
  } catch (error) {
    next(error);
  }
});

app.post("/internal/browser-subscriptions/delete", async (req, res, next) => {
  try {
    await enforceInternalAuth(req);
    const input = parseBrowserSubscriptionDelete(req.body);
    const subscription = await updateBrowserPushSubscriptionCommunicationPreference(input);
    res.status(200).json({
      ok: true,
      deleted: false,
      browser_subscription_id: input.browser_subscription_id,
      routine_notifications_enabled: subscription.routine_notifications_enabled !== false,
      communications_opt_out: subscription.routine_notifications_enabled === false
    });
  } catch (error) {
    next(error);
  }
});

app.post("/internal/browser-subscriptions/resolve", async (req, res, next) => {
  try {
    await enforceInternalAuth(req);
    const input = parseBrowserSubscriptionDelete(req.body);
    const subscription = await resolveBrowserPushSubscriptionOwnership(input);
    res.status(200).json({
      ok: true,
      browser_subscription_id: subscription.id,
      browser_installation_id: subscription.browser_installation_id,
      status: subscription.status,
      permission: subscription.permission,
      routine_notifications_enabled: subscription.routine_notifications_enabled !== false,
      user_email: subscription.user_email || null,
      email_validation_id: subscription.email_validation_id || null,
      email_validation_status: subscription.email_validation_status || null,
      email_validation_checked_at: subscription.email_validation_checked_at || null,
      email_validation_error: subscription.email_validation_error || null,
      notification_link: browserSubscriptionNotificationLink(subscription),
      last_seen_at: subscription.last_seen_at,
      date_updated: subscription.date_updated
    });
  } catch (error) {
    next(error);
  }
});

app.post("/internal/browser-push/public-key", async (req, res, next) => {
  try {
    await enforceInternalAuth(req);
    const publicKey = await resolveBrowserPushPublicKey();
    res.status(200).json({ ok: true, public_key: publicKey });
  } catch (error) {
    next(error);
  }
});

app.post("/internal/browser-subscriptions/lifecycle/cleanup", async (req, res, next) => {
  try {
    await enforceInternalAuth(req);
    const input = parseBrowserSubscriptionCleanup(req.body);
    const summary = await cleanupBrowserPushSubscriptions(input);
    res.status(200).json({ ok: true, ...summary });
  } catch (error) {
    next(error);
  }
});

app.post("/internal/browser-subscriptions/search", async (req, res, next) => {
  try {
    await enforceInternalAuth(req);
    const input = parseBrowserSubscriptionSearch(req.body);
    const subscriptions = await searchBrowserPushSubscriptions(input);
    res.status(200).json({
      ok: true,
      browser_subscriptions: subscriptions,
      count: subscriptions.length
    });
  } catch (error) {
    next(error);
  }
});

app.post("/internal/browser-subscriptions/browse", async (req, res, next) => {
  try {
    await enforceInternalAuth(req);
    const input = parseBrowserSubscriptionBrowse(req.body);
    const result = await browseBrowserPushSubscriptions(input);
    res.status(200).json({
      ok: true,
      ...result
    });
  } catch (error) {
    next(error);
  }
});

app.post("/internal/browser-subscriptions/stats", async (req, res, next) => {
  try {
    await enforceInternalAuth(req);
    const input = parseBrowserSubscriptionStats(req.body);
    const stats = await getBrowserPushSubscriptionStats(input);
    res.status(200).json({
      ok: true,
      stats
    });
  } catch (error) {
    next(error);
  }
});

app.post("/internal/browser-subscriptions/preferred", async (req, res, next) => {
  try {
    await enforceInternalAuth(req);
    const input = parseBrowserSubscriptionPreference(req.body);
    const subscription = await setPreferredBrowserPushSubscription(input);
    res.status(200).json({
      ok: true,
      browser_subscription_id: subscription.id,
      browser_installation_id: subscription.browser_installation_id,
      is_preferred: subscription.is_preferred === true
    });
  } catch (error) {
    next(error);
  }
});

app.post("/internal/browser-subscriptions/routing", async (req, res, next) => {
  try {
    await enforceInternalAuth(req);
    const input = parseBrowserSubscriptionRouting(req.body);
    const result = await setBrowserPushSubscriptionRouting(input);
    res.status(200).json({ ok: true, ...result });
  } catch (error) {
    next(error);
  }
});

app.post("/internal/browser-subscriptions/:id/lifecycle", async (req, res, next) => {
  try {
    await enforceInternalAuth(req);
    const input = parseBrowserSubscriptionLifecyclePatch(req.body);
    const subscription = await patchBrowserPushSubscriptionLifecycle(req.params.id, input);
    res.status(200).json({
      ok: true,
      browser_subscription_id: subscription.id,
      status: subscription.status
    });
  } catch (error) {
    next(error);
  }
});

app.get("/internal/browser-subscriptions/:id", async (req, res, next) => {
  try {
    await enforceInternalAuth(req);
    // Intentionally omitted from OpenAPI so gateway/action generation does not publish subscription material.
    const subscription = await getBrowserPushSubscription(req.params.id);
    res.status(200).json({ ok: true, browser_subscription: subscription });
  } catch (error) {
    next(error);
  }
});

app.get("/internal/notifications/:id", async (req, res, next) => {
  try {
    await enforceInternalAuth(req);
    const record = await getNotificationRequest(req.params.id);
    res.status(200).json({ ok: true, notification_request: record });
  } catch (error) {
    next(error);
  }
});

app.post("/internal/notifications/:id/status", async (req, res, next) => {
  try {
    await enforceInternalAuth(req);
    const patch = parseNotificationStatusPatch(req.body);
    const status = await patchNotificationStatus(req.params.id, patch);
    res.status(200).json({ ok: true, notification_request_id: req.params.id, status });
  } catch (error) {
    next(error);
  }
});

app.post("/internal/notifications/:id/delivery-attempts", async (req, res, next) => {
  try {
    await enforceInternalAuth(req);
    const input = parseDeliveryAttempt(req.body);
    const attempt = await createDeliveryAttempt(req.params.id, input);
    res.status(200).json({
      ok: true,
      notification_request_id: req.params.id,
      delivery_attempt_id: attempt.id,
      status: input.status
    });
  } catch (error) {
    next(error);
  }
});

app.use((_req, res) => {
  res.status(404).json({ error: { message: "Not found", status: 404 } });
});

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const status = err instanceof ZodError
    ? 422
    : Math.max(400, Math.min(599, Number((err as { status?: number }).status) || 500));
  const message = err instanceof ZodError
    ? err.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ")
    : err instanceof Error ? err.message : "Internal server error";

  if (status >= 500) {
    const body = asRecord(_req.body) ? redactJsonRecord(asRecord(_req.body) ?? {}) : {};
    console.error(`[platform-notification-service] request failed status=${status}: ${truncate(message, 1000)} body=${truncate(JSON.stringify(body), 1000)}`);
  }

  res.status(status).json({
    error: {
      message,
      status
    }
  });
});

app.listen(config.port, () => {
  console.log(`[platform-notification-service] listening on :${config.port} topic=${config.notificationRequestedTopic}`);
  scheduleBrowserSubscriptionCleanup();
  scheduleNotificationRequestReconcile();
  scheduleNotificationDispatcher();
});

function listenForBillingEmail(port: number, handlers: Record<string, (body: unknown) => ReturnType<typeof signalPreviewEmailInput>>) {
  const billing = express();
  billing.disable("x-powered-by");
  billing.use(express.json({ limit: "2kb" }));
  for (const [path, parse] of Object.entries(handlers)) {
    billing.post(path, async (req, res) => {
      const input = parse(req.body);
      if (!config.notificationSchedulerEnabled) {
        res.status(503).json({ ok: false });
        return;
      }
      const result = await queueNotificationInput(input);
      if (result.record_id && ["failed", "canceled", "partially_sent"].includes(result.status)) {
        res.status(409).json({ ok: false });
        return;
      }
      if (!result.record_id) {
        res.status(503).json({ ok: false });
        return;
      }
      res.status(result.duplicate ? 200 : 202).json(
        notificationQueuedPayload(result.record_id, result.duplicate, result.status, result.correlation_id)
      );
    });
  }
  billing.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = error instanceof ZodError ? 422
      : [400, 413, 415].includes(Number((error as { status?: number })?.status))
        ? Number((error as { status?: number }).status) : 503;
    if (status === 503) console.error("[platform-notification-service] billing email intake unavailable.");
    res.status(status).json({ ok: false });
  });
  billing.listen(port);
}

if (config.signalPreviewOnboardingEnabled) {
  listenForBillingEmail(8082, Object.fromEntries(signalPreviewEmailPaths.map(kind =>
    [`/v1/signal/preview/${kind}`, (body: unknown) => signalPreviewEmailInput(kind, body)])));
}
if (config.signalProductionOnboardingEnabled) {
  listenForBillingEmail(8084, { "/v1/signal/production/onboarding": signalProductionWelcomeInput });
}
