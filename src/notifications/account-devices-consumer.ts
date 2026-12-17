import { asRecord, asString, type JsonRecord } from "../lib/json.js";
import { createKafka } from "../lib/kafka.js";
import { optionalVaultValue } from "../lib/vault.js";
import { config } from "../config.js";
import { listAccountNotificationDevices, removeAccountNotificationDevice, setAccountNotificationRouting } from "./account-devices.js";

const handler = "account-notification-devices";
const requestTopic = "account.notification-devices.requests.v1";
const responseTopic = "account.notification-devices.responses.v1";
let ready = false;

export function accountDevicesConsumerReady(): { enabled: boolean; ok: boolean } {
  return { enabled: config.accountDevicesEnabled, ok: !config.accountDevicesEnabled || ready };
}

export async function accountDevicesResponse(request: JsonRecord): Promise<JsonRecord | null> {
  const route = asRecord(request.route);
  const options = asRecord(request.options);
  const payload = asRecord(request.payload);
  const requestId = asString(request.request_id);
  const clientId = asString(request.client_id);
  const expires = Date.parse(asString(options?.expires_at));
  if (request.spec_version !== "async.request.v1" || route?.handler !== handler || (!["list", "remove", "set-routing"].includes(asString(route.operation)))
      || options?.reply_topic !== responseTopic || !/^[0-9a-f-]{36}$/.test(requestId)
      || !/^account-notification-devices:(internal|external):[A-Za-z0-9_-]{1,128}$/.test(clientId)
      || !Number.isFinite(expires) || expires <= Date.now()) return null;

  const result = {
    spec_version: "async.response.v1",
    request_id: requestId,
    client_id: clientId,
    completed_at: new Date().toISOString(),
  };
  try {
    const email = asString(payload?.verified_email);
    const response = route.operation === "remove"
      ? await removeAccountNotificationDevice(email, asString(payload?.device_id))
      : route.operation === "set-routing"
        ? await setAccountNotificationRouting(email, asString(payload?.target), asString(payload?.favorite_device_id))
        : await listAccountNotificationDevices(email, asString(payload?.cursor));
    return { ...result, status: "succeeded", response_payload: response };
  } catch {
    return { ...result, status: "failed", error_payload: { code: route.operation === "remove" ? "DEVICE_REMOVE_UNAVAILABLE"
      : route.operation === "set-routing" ? "DEVICE_ROUTING_UNAVAILABLE" : "DEVICE_LIST_UNAVAILABLE" } };
  }
}

export async function watchAccountNotificationDevices(): Promise<void> {
  if (!config.kafkaEnabled || !config.accountDevicesEnabled) return;
  while (true) {
    try {
      const path = "secret/data/kafka-scram-user-account-notification-devices";
      const [username, password] = await Promise.all([
        optionalVaultValue(path, "value"), optionalVaultValue(`${path}-password`, "value"),
      ]);
      if (!username || !password) throw new Error("Notification-device Kafka credentials are unavailable.");
      const kafka = await createKafka({ username, password });
      const producer = kafka.producer();
      const consumer = kafka.consumer({ groupId: `${handler}-v1` });
      try {
        await producer.connect();
        await consumer.connect();
        await consumer.subscribe({ topic: requestTopic, fromBeginning: true });
        await new Promise<void>((resolve, reject) => {
          consumer.on(consumer.events.GROUP_JOIN, () => { ready = true; });
          consumer.on(consumer.events.STOP, () => { ready = false; resolve(); });
          consumer.on(consumer.events.CRASH, ({ payload }) => {
            ready = false;
            if (!payload.restart) reject(payload.error);
          });
          consumer.run({ eachMessage: async ({ message }) => {
            let request: JsonRecord | null | undefined;
            try {
              request = asRecord(JSON.parse(message.value?.toString("utf8") ?? ""));
            } catch {
              return;
            }
            const response = request && await accountDevicesResponse(request);
            if (response) await producer.send({ topic: responseTopic, acks: -1,
              messages: [{ key: asString(response.request_id), value: JSON.stringify(response) }] });
          } }).catch(reject);
        });
      } finally {
        ready = false;
        await Promise.allSettled([consumer.disconnect(), producer.disconnect()]);
      }
    } catch {
      console.error("[platform-notification-service] Account notification-device listener unavailable");
    }
    await new Promise((resolve) => setTimeout(resolve, 30_000));
  }
}
