import { z } from "zod";
import type { PagePosition } from "../../application/dto/pagination";
import type { CursorCodec } from "./cursor-codec";

/**
 * Shared "optional limit + optional cursor" list input handling for the
 * REST / Web / MCP surfaces. Range validation of `limit` stays in the
 * Application pagination contract.
 */
export const listInputSchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().optional(),
});

export type ParsedListInput<Id extends string> = {
  readonly limit?: number;
  readonly after: PagePosition<Id> | null;
};

export function parseListInput<Id extends string>(
  raw: unknown,
  codec: CursorCodec<Id>,
): ParsedListInput<Id> {
  const input = listInputSchema.parse(raw);
  return {
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    after: input.cursor !== undefined ? codec.decode(input.cursor) : null,
  };
}
