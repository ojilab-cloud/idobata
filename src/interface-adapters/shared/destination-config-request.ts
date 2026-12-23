import { z } from "zod";
import { KIND_NAME as WEBHOOK_KIND_NAME } from "../../transports/webhook/kind";
import { webhookConfigSchema } from "../../transports/webhook/schema";

/**
 * Destination registration request schema shared by the REST and Web
 * management surfaces. `transport_kind` discriminates a union whose config
 * branches are provided by the Transport implementations themselves.
 * A new Transport adds its branch here alongside its registry entry.
 */
export const destinationConfigRequestSchema = z.discriminatedUnion("transport_kind", [
  z.strictObject({
    name: z.string().min(1).max(200),
    transport_kind: z.literal(WEBHOOK_KIND_NAME),
    config: webhookConfigSchema,
  }),
]);

export type DestinationConfigRequest = z.infer<typeof destinationConfigRequestSchema>;
