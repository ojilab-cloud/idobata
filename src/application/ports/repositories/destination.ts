import type { Destination, DestinationId } from "../../../domain/entities/destination";
import type { PageRequest, PageResult } from "../../dto/pagination";

export type ListDestinationsFilter = {
  readonly includeDisabled: boolean;
};

/**
 * Persistence port for the Destination aggregate.
 *
 * Transport-specific configuration enters as an opaque validated value on
 * creation; encryption and storage layout are Infrastructure concerns. No
 * API on this port ever returns stored configuration.
 */
export interface DestinationRepository {
  /**
   * Persists a new Destination together with its transport config in one
   * atomic write and returns the Destination as persisted. The config is
   * encrypted by the implementation and is not readable back through this
   * port.
   */
  readonly createDestination: (input: {
    readonly destination: Destination;
    readonly config: unknown;
  }) => Promise<Destination>;
  /** Point read including disabled Destinations; null when unknown. */
  readonly describeDestination: (id: DestinationId) => Promise<Destination | null>;
  /**
   * Keyset scan from the newest record (created_at_ms DESC, id DESC), resuming after the cursor position.
   * Disabled Destinations appear only when the filter asks for them.
   */
  readonly scanDestinations: (
    page: PageRequest<DestinationId>,
    filter: ListDestinationsFilter,
  ) => Promise<PageResult<Destination, DestinationId>>;
  /**
   * Terminal disable: sets disabled_at_ms and destroys the encrypted config
   * atomically, returning the Destination as persisted. Never un-disables.
   * Idempotent — an already-disabled Destination is returned unchanged
   * (its original disabledAtMs preserved). Null when the id is unknown.
   */
  readonly disableDestination: (id: DestinationId, nowMs: number) => Promise<Destination | null>;
}
