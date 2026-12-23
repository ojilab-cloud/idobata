import { createTransportDispatcher } from "../../application/ports/delivery-transport";
import type { Logger } from "../../application/ports/logger";
import { createBackoffRetryPolicy } from "../../application/ports/retry-policy";
import { createUseCases, type UseCases } from "../../application/use-cases";
import {
  createProcessDeliveryInteractor,
  type ProcessDeliveryInteractor,
} from "../../application/use-cases/process-delivery";
import {
  createReconcilePendingDeliveriesInteractor,
  type ReconcilePendingDeliveriesInteractor,
} from "../../application/use-cases/reconcile-pending-deliveries";
import {
  createAesGcmConfigCrypto,
  importConfigKey,
} from "../../interface-adapters/gateways/config-crypto";
import {
  createD1DeliveryRepository,
  createD1DestinationConfigSource,
  createD1DestinationRepository,
  createD1GroupRepository,
  createD1MessageRepository,
} from "../../interface-adapters/gateways/d1-repositories";
import { createWebhookTransport } from "../../transports/webhook/adapter";
import { asLoggerPort, createRequestLogger, createRootLogger } from "../observability/logger";
import { type AccessVerifier, createAccessVerifier } from "./access";
import { parseActorScopeMapping } from "./actor";
import { createCloudflareDeliveryQueue } from "./delivery-queue";
import type { Env } from "./env";

/**
 * Composition container: builds the object graph from Cloudflare bindings.
 * src/index.ts stays a thin entrypoint; no business logic lives here either,
 * only wiring (docs/infrastructure/README.md "Composition Shell").
 *
 * The *For factories take the work-item-scoped Logger so Application logs
 * carry the same request_id as the surrounding controller / consumer logs.
 */
export type Container = {
  readonly loggerFor: (requestId: string) => Logger;
  readonly useCasesFor: (log: Logger) => UseCases;
  readonly processDeliveryFor: (log: Logger) => ProcessDeliveryInteractor;
  readonly reconcileFor: (log: Logger) => ReconcilePendingDeliveriesInteractor;
  readonly accessVerifier: AccessVerifier;
  readonly scopeMapping: Readonly<Record<string, readonly string[]>>;
};

let containerPromise: Promise<Container> | null = null;

export function getContainer(env: Env): Promise<Container> {
  containerPromise ??= buildContainer(env);
  return containerPromise;
}

async function buildContainer(env: Env): Promise<Container> {
  const rootLogger = createRootLogger(env.LOG_MODE === "pretty" ? "pretty" : "json");
  const key = await importConfigKey(env.CONFIG_ENCRYPTION_KEY);
  const oldId = env.PREVIOUS_CONFIG_ENCRYPTION_KEY_ID;
  const oldKey = env.PREVIOUS_CONFIG_ENCRYPTION_KEY;
  if (
    !env.CONFIG_ENCRYPTION_KEY_ID?.trim() ||
    ((oldId !== undefined || oldKey !== undefined) &&
      (!oldId?.trim() || !oldKey || oldId === env.CONFIG_ENCRYPTION_KEY_ID))
  )
    throw new Error("Invalid configuration key rotation settings");
  const configCrypto = createAesGcmConfigCrypto({
    ...(oldId && oldKey ? { previous: { keyId: oldId, key: await importConfigKey(oldKey) } } : {}),
    keyId: env.CONFIG_ENCRYPTION_KEY_ID,
    key,
  });
  const destinationRepository = createD1DestinationRepository(env.DB, configCrypto);
  const groupRepository = createD1GroupRepository(env.DB);
  const messageRepository = createD1MessageRepository(env.DB);
  const deliveryRepository = createD1DeliveryRepository(env.DB);
  const configSource = createD1DestinationConfigSource(env.DB, configCrypto);
  const queue = createCloudflareDeliveryQueue(env.DELIVERY_QUEUE);
  const dispatcher = createTransportDispatcher([createWebhookTransport({ configSource })]);
  const retryPolicy = createBackoffRetryPolicy();
  const clock = { nowMs: () => Date.now() };

  return {
    loggerFor: (requestId) => asLoggerPort(createRequestLogger(rootLogger, requestId)),
    useCasesFor: (logger) =>
      createUseCases({
        destinationRepository,
        groupRepository,
        messageRepository,
        deliveryRepository,
        queue,
        clock,
        logger,
      }),
    processDeliveryFor: (logger) =>
      createProcessDeliveryInteractor({
        destinationRepository,
        messageRepository,
        deliveryRepository,
        dispatcher,
        retryPolicy,
        clock,
        logger,
      }),
    reconcileFor: (logger) =>
      createReconcilePendingDeliveriesInteractor({ deliveryRepository, queue, clock, logger }),
    accessVerifier: createAccessVerifier({
      teamDomain: env.ACCESS_TEAM_DOMAIN,
      aud: env.ACCESS_AUD,
    }),
    scopeMapping: parseActorScopeMapping(env.ACTOR_SCOPES_JSON),
  };
}
