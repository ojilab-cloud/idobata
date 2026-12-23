import { z } from "zod";

/**
 * Webhook Transport owns these schemas. The REST / Web management surface
 * composes the config schema into its transport_kind-discriminated union;
 * the content schema is enforced only at delivery time.
 */

export const webhookConfigSchema = z.strictObject({
  url: z.url({ protocol: /^https$/ }).refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return !url.username && !url.password && !url.hash;
  }),
});

export type WebhookDestinationConfigInput = z.infer<typeof webhookConfigSchema>;

/** Webhook message content: any JSON object; forwarded as the POST body. */
export const webhookContentSchema = z.looseObject({});

export type WebhookMessageContent = z.infer<typeof webhookContentSchema>;
