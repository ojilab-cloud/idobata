import type { Destination, DestinationId } from "../../domain/entities/destination";
import { createDestination } from "../../domain/entities/destination";
import type { TransportKind } from "../../transports/registry";
import type { PagePosition, PageResult } from "../dto/pagination";
import { resolvePageLimit } from "../dto/pagination";
import type { Clock } from "../ports/clock";
import type { DestinationRepository } from "../ports/repositories/destination";
import type { ActorContext } from "../security/actor-context";
import { ensureScope } from "../security/actor-context";
import { ResourceNotFoundError } from "./errors";

export type RegisterDestinationInput = {
  readonly name: string;
  readonly transportKind: TransportKind;
  /** Transport-specific config, already validated by the boundary union schema. */
  readonly config: unknown;
};

export interface RegisterDestinationInteractor {
  /**
   * Registers a new Destination and stores its transport config (write-only
   * from here on). Returns the Destination as persisted.
   * @throws {AuthorizationError} without the `destinations:manage` scope.
   */
  readonly execute: (actor: ActorContext, input: RegisterDestinationInput) => Promise<Destination>;
}

export function createRegisterDestinationInteractor(deps: {
  readonly destinationRepository: DestinationRepository;
  readonly clock: Clock;
}): RegisterDestinationInteractor {
  return {
    execute: async (actor, input) => {
      ensureScope(actor, "destinations:manage");
      const destination = createDestination({
        name: input.name,
        transportKind: input.transportKind,
        nowMs: deps.clock.nowMs(),
      });
      return deps.destinationRepository.createDestination({ destination, config: input.config });
    },
  };
}

export interface DisableDestinationInteractor {
  /**
   * Terminally disables a Destination: irreversible, destroys the stored
   * config, keeps history. Idempotent — disabling an already-disabled
   * Destination succeeds silently.
   * @throws {ResourceNotFoundError} when the Destination is unknown.
   * @throws {AuthorizationError} without the `destinations:manage` scope.
   */
  readonly execute: (actor: ActorContext, destinationId: DestinationId) => Promise<void>;
}

/**
 * Terminal disable (the Web/REST "delete"): irreversible, destroys the
 * encrypted config, keeps all history. Re-sending is idempotent.
 */
export function createDisableDestinationInteractor(deps: {
  readonly destinationRepository: DestinationRepository;
  readonly clock: Clock;
}): DisableDestinationInteractor {
  return {
    execute: async (actor, destinationId) => {
      ensureScope(actor, "destinations:manage");
      const destination = await deps.destinationRepository.disableDestination(
        destinationId,
        deps.clock.nowMs(),
      );
      if (destination === null) {
        throw new ResourceNotFoundError("Destination not found");
      }
    },
  };
}

export type ListDestinationsInput = {
  readonly limit?: number;
  readonly after: PagePosition<DestinationId> | null;
  readonly includeDisabled?: boolean;
};

export interface ListDestinationsInteractor {
  /**
   * Keyset-paginated Destination list, newest first; disabled Destinations
   * are excluded unless `includeDisabled` is set.
   * @throws {InvalidPageLimitError} for an out-of-range limit.
   * @throws {AuthorizationError} without the `destinations:read` scope.
   */
  readonly execute: (
    actor: ActorContext,
    input: ListDestinationsInput,
  ) => Promise<PageResult<Destination, DestinationId>>;
}

export function createListDestinationsInteractor(deps: {
  readonly destinationRepository: DestinationRepository;
}): ListDestinationsInteractor {
  return {
    execute: async (actor, input) => {
      ensureScope(actor, "destinations:read");
      return deps.destinationRepository.scanDestinations(
        { limit: resolvePageLimit(input.limit), after: input.after },
        { includeDisabled: input.includeDisabled ?? false },
      );
    },
  };
}

export interface GetDestinationInteractor {
  /**
   * Point read of one Destination, disabled included.
   * @throws {ResourceNotFoundError} when the Destination is unknown.
   * @throws {AuthorizationError} without the `destinations:read` scope.
   */
  readonly execute: (actor: ActorContext, destinationId: DestinationId) => Promise<Destination>;
}

export function createGetDestinationInteractor(deps: {
  readonly destinationRepository: DestinationRepository;
}): GetDestinationInteractor {
  return {
    execute: async (actor, destinationId) => {
      ensureScope(actor, "destinations:read");
      const destination = await deps.destinationRepository.describeDestination(destinationId);
      if (destination === null) {
        throw new ResourceNotFoundError("Destination not found");
      }
      return destination;
    },
  };
}
