import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";
import { asDeliveryID } from "../../../domain/entities/delivery";
import { asDestinationID } from "../../../domain/entities/destination";
import { asGroupID } from "../../../domain/entities/group";
import { asIdempotencyKey, asMessageID } from "../../../domain/entities/message";
import type { PublishTarget } from "../../../domain/entities/publish-target";
import {
  RequestValidationError,
  respondRestError,
  restErrorBody,
} from "../../presenters/rest/error";
import { presentPage } from "../../presenters/rest/presenters";
import {
  presentDelivery,
  presentDestination,
  presentGroup,
  presentMessage,
} from "../../presenters/shared/entities";
import {
  deliveryCursorCodec,
  destinationCursorCodec,
  groupCursorCodec,
  messageCursorCodec,
} from "../../shared/cursors";
import { destinationConfigRequestSchema } from "../../shared/destination-config-request";
import type { AppEnv } from "../../shared/http-context";
import { actorOf } from "../../shared/http-context";
import { parseListInput } from "../../shared/list-input";

const publishBodySchema = z.strictObject({
  target: z.strictObject({
    type: z.enum(["destination", "group"]),
    id: z.string().min(1),
  }),
  message: z.unknown(),
});

const addMemberBodySchema = z.strictObject({
  destination_id: z.string().min(1),
});

const createGroupBodySchema = z.strictObject({
  name: z.string().min(1).max(200),
  description: z.string().max(2000).nullish(),
});

async function parseJsonBody<S extends z.ZodType>(
  c: Context<AppEnv>,
  schema: S,
  message: string,
): Promise<z.infer<S>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new RequestValidationError("Request body must be JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new RequestValidationError(message);
  }
  return parsed.data as z.infer<S>;
}

/**
 * REST JSON API for machine-to-machine clients under /api/v1
 * (docs/interfaces/rest.md). Mounted by the composition shell; the actor
 * is resolved from the Cloudflare Access Service Token before routing, and
 * the use case bundle comes from the request context. Only `service`
 * actors are accepted: human Access sessions belong to the Web surface.
 */
export function createRestRouter(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.onError((error, c) => respondRestError(c, error));

  app.use("*", async (c, next) => {
    const actor = c.get("actor");
    if (actor === null) {
      return c.json(
        restErrorBody("authentication_required", "Authentication required", c.get("requestId")),
        401,
      );
    }
    if (actor.type !== "service") {
      return c.json(
        restErrorBody(
          "service_auth_required",
          "The REST API requires a service identity",
          c.get("requestId"),
        ),
        403,
      );
    }
    return next();
  });

  // --- Publish -----------------------------------------------------------

  app.post("/messages", async (c) => {
    const idempotencyKeyHeader = c.req.header("Idempotency-Key");
    if (idempotencyKeyHeader === undefined) {
      throw new RequestValidationError("Idempotency-Key header is required");
    }
    const body = await parseJsonBody(c, publishBodySchema, "Invalid publish request body");
    const target: PublishTarget =
      body.target.type === "destination"
        ? { type: "destination", destinationId: asDestinationID(body.target.id) }
        : { type: "group", groupId: asGroupID(body.target.id) };
    const output = await c.get("useCases").publishMessage.execute(actorOf(c), {
      target,
      content: body.message,
      idempotencyKey: asIdempotencyKey(idempotencyKeyHeader),
    });
    return c.json(
      {
        message_id: output.messageId as string,
        delivery_ids: output.deliveryIds as readonly string[],
        status: "accepted",
      },
      202,
    );
  });

  // --- Destinations ------------------------------------------------------

  app.post("/destinations", async (c) => {
    const body = await parseJsonBody(
      c,
      destinationConfigRequestSchema,
      "Invalid destination registration body",
    );
    const destination = await c.get("useCases").registerDestination.execute(actorOf(c), {
      name: body.name,
      transportKind: body.transport_kind,
      config: body.config,
    });
    return c.json(presentDestination(destination), 201);
  });

  app.get("/destinations", async (c) => {
    const page = await c.get("useCases").listDestinations.execute(actorOf(c), {
      ...parseListInput(c.req.query(), destinationCursorCodec),
      includeDisabled: c.req.query("include_disabled") === "true",
    });
    return c.json(presentPage(page, destinationCursorCodec, presentDestination));
  });

  app.get("/destinations/:id", async (c) => {
    const destination = await c
      .get("useCases")
      .getDestination.execute(actorOf(c), asDestinationID(c.req.param("id")));
    return c.json(presentDestination(destination));
  });

  app.delete("/destinations/:id", async (c) => {
    // Not a physical delete: terminal disable via DisableDestinationInteractor.
    await c
      .get("useCases")
      .disableDestination.execute(actorOf(c), asDestinationID(c.req.param("id")));
    return c.body(null, 204);
  });

  // --- Groups ------------------------------------------------------------

  app.post("/groups", async (c) => {
    const body = await parseJsonBody(c, createGroupBodySchema, "Invalid group creation body");
    const group = await c.get("useCases").createGroup.execute(actorOf(c), {
      name: body.name,
      description: body.description ?? null,
    });
    return c.json(presentGroup(group), 201);
  });

  app.get("/groups", async (c) => {
    const page = await c
      .get("useCases")
      .listGroups.execute(actorOf(c), parseListInput(c.req.query(), groupCursorCodec));
    return c.json(presentPage(page, groupCursorCodec, presentGroup));
  });

  app.get("/groups/:id", async (c) => {
    const group = await c
      .get("useCases")
      .getGroup.execute(actorOf(c), asGroupID(c.req.param("id")));
    return c.json(presentGroup(group));
  });

  app.get("/groups/:id/destinations", async (c) => {
    const groupId = asGroupID(c.req.param("id"));
    const page = await c
      .get("useCases")
      .listGroupMembers.execute(
        actorOf(c),
        groupId,
        parseListInput(c.req.query(), destinationCursorCodec),
      );
    return c.json(presentPage(page, destinationCursorCodec, presentDestination));
  });

  app.post("/groups/:id/destinations", async (c) => {
    const body = await parseJsonBody(c, addMemberBodySchema, "Invalid membership body");
    await c
      .get("useCases")
      .addDestinationToGroup.execute(
        actorOf(c),
        asGroupID(c.req.param("id")),
        asDestinationID(body.destination_id),
      );
    return c.body(null, 204);
  });

  app.delete("/groups/:id/destinations/:destinationId", async (c) => {
    await c
      .get("useCases")
      .removeDestinationFromGroup.execute(
        actorOf(c),
        asGroupID(c.req.param("id")),
        asDestinationID(c.req.param("destinationId")),
      );
    return c.body(null, 204);
  });

  // --- Messages / Deliveries --------------------------------------------

  app.get("/messages", async (c) => {
    const page = await c
      .get("useCases")
      .listMessages.execute(actorOf(c), parseListInput(c.req.query(), messageCursorCodec));
    return c.json(presentPage(page, messageCursorCodec, presentMessage));
  });

  app.get("/messages/:id", async (c) => {
    const message = await c
      .get("useCases")
      .getMessage.execute(actorOf(c), asMessageID(c.req.param("id")));
    return c.json(presentMessage(message));
  });

  app.get("/deliveries", async (c) => {
    const page = await c
      .get("useCases")
      .listDeliveries.execute(actorOf(c), parseListInput(c.req.query(), deliveryCursorCodec));
    return c.json(presentPage(page, deliveryCursorCodec, presentDelivery));
  });

  app.get("/deliveries/:id", async (c) => {
    const delivery = await c
      .get("useCases")
      .getDelivery.execute(actorOf(c), asDeliveryID(c.req.param("id")));
    return c.json(presentDelivery(delivery));
  });

  return app;
}
