import {
  createMcpHandler,
  hostHeaderValidationResponse,
  McpServer,
  originValidationResponse,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Logger } from "../../../application/ports/logger";
import type { ActorContext, BrokerScope } from "../../../application/security/actor-context";
import { ensureScope } from "../../../application/security/actor-context";
import type { UseCases } from "../../../application/use-cases";
import { asDeliveryID } from "../../../domain/entities/delivery";
import { asDestinationID } from "../../../domain/entities/destination";
import { asGroupID } from "../../../domain/entities/group";
import { asIdempotencyKey, asMessageID } from "../../../domain/entities/message";
import type { PublishTarget } from "../../../domain/entities/publish-target";
import { ExpectedError } from "../../../domain/errors";
import {
  presentCursorPage,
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
import { listInputSchema, parseListInput } from "../../shared/list-input";

const publishInputSchema = z.object({
  target: z.object({
    type: z.enum(["destination", "group"]),
    id: z.string().min(1),
  }),
  message: z.unknown(),
  idempotency_key: z.string().min(1),
});

const createGroupInputSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
});

const membershipInputSchema = z.object({
  group: z.string().min(1),
  destination_id: z.string().min(1),
});

const groupMembersInputSchema = listInputSchema.extend({
  group: z.string().min(1),
});

/**
 * MCP interface for ChatGPT (docs/interfaces/mcp.md), served through the
 * official `@modelcontextprotocol/server` v2 Streamable HTTP handler. Each
 * tool wraps one Application use case behind its scope check; MCP sessions
 * hold no application state and OAuth happens outside this handler in the
 * composition shell. Destination config management is intentionally NOT
 * exposed here.
 */
export type McpHttpHandlerDeps = {
  readonly actor: ActorContext;
  readonly useCases: UseCases;
  readonly log: Logger;
  readonly allowedHostnames: readonly string[];
  readonly allowedOriginHostnames: readonly string[];
};

function success(output: object) {
  const structuredContent = output as Readonly<Record<string, unknown>>;
  return {
    content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }],
    structuredContent,
    isError: false,
  };
}

function failure(error: unknown, log: Logger, operation: string) {
  const payload: Readonly<Record<string, unknown>> =
    error instanceof ExpectedError
      ? { code: error.code, message: error.message }
      : { code: "internal_error", message: "Internal error" };
  if (!(error instanceof ExpectedError)) {
    log.error("unexpected mcp tool error", {
      operation,
      error_name: error instanceof Error ? error.name : typeof error,
    });
  }
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true,
  };
}

async function runTool<Output extends object>(
  deps: McpHttpHandlerDeps,
  operation: string,
  scope: BrokerScope,
  execute: () => Promise<Output>,
) {
  try {
    ensureScope(deps.actor, scope);
    return success(await execute());
  } catch (error) {
    return failure(error, deps.log, operation);
  }
}

function createMcpServer(deps: McpHttpHandlerDeps): McpServer {
  const server = new McpServer({ name: "idobata", version: "0.1.0" });

  server.registerTool(
    "list_destinations",
    {
      description: "List active destinations (cursor pagination, newest first).",
      inputSchema: listInputSchema,
    },
    (input) =>
      runTool(deps, "list_destinations", "destinations:read", async () =>
        presentCursorPage(
          await deps.useCases.listDestinations.execute(deps.actor, {
            ...parseListInput(input, destinationCursorCodec),
          }),
          destinationCursorCodec,
          presentDestination,
        ),
      ),
  );

  server.registerTool(
    "get_destination",
    {
      description: "Get one destination by id.",
      inputSchema: z.object({ destination: z.string().min(1) }),
    },
    (input) =>
      runTool(deps, "get_destination", "destinations:read", async () =>
        presentDestination(
          await deps.useCases.getDestination.execute(
            deps.actor,
            asDestinationID(input.destination),
          ),
        ),
      ),
  );

  server.registerTool(
    "list_groups",
    {
      description: "List groups (cursor pagination, newest first).",
      inputSchema: listInputSchema,
    },
    (input) =>
      runTool(deps, "list_groups", "groups:read", async () =>
        presentCursorPage(
          await deps.useCases.listGroups.execute(
            deps.actor,
            parseListInput(input, groupCursorCodec),
          ),
          groupCursorCodec,
          presentGroup,
        ),
      ),
  );

  server.registerTool(
    "get_group",
    {
      description: "Get one group by id.",
      inputSchema: z.object({ group: z.string().min(1) }),
    },
    (input) =>
      runTool(deps, "get_group", "groups:read", async () =>
        presentGroup(await deps.useCases.getGroup.execute(deps.actor, asGroupID(input.group))),
      ),
  );

  server.registerTool(
    "list_group_members",
    {
      description: "List a group's active destination members with cursor pagination.",
      inputSchema: groupMembersInputSchema,
    },
    (input) =>
      runTool(deps, "list_group_members", "groups:read", async () => {
        const groupId = asGroupID(input.group);
        return presentCursorPage(
          await deps.useCases.listGroupMembers.execute(
            deps.actor,
            groupId,
            parseListInput(input, destinationCursorCodec),
          ),
          destinationCursorCodec,
          presentDestination,
        );
      }),
  );

  server.registerTool(
    "list_messages",
    {
      description: "List published messages (cursor pagination, newest first).",
      inputSchema: listInputSchema,
    },
    (input) =>
      runTool(deps, "list_messages", "messages:read", async () =>
        presentCursorPage(
          await deps.useCases.listMessages.execute(
            deps.actor,
            parseListInput(input, messageCursorCodec),
          ),
          messageCursorCodec,
          presentMessage,
        ),
      ),
  );

  server.registerTool(
    "get_message",
    {
      description: "Get one message by id.",
      inputSchema: z.object({ message_id: z.string().min(1) }),
    },
    (input) =>
      runTool(deps, "get_message", "messages:read", async () =>
        presentMessage(
          await deps.useCases.getMessage.execute(deps.actor, asMessageID(input.message_id)),
        ),
      ),
  );

  server.registerTool(
    "list_deliveries",
    {
      description: "List deliveries (cursor pagination, newest first).",
      inputSchema: listInputSchema,
    },
    (input) =>
      runTool(deps, "list_deliveries", "deliveries:read", async () =>
        presentCursorPage(
          await deps.useCases.listDeliveries.execute(
            deps.actor,
            parseListInput(input, deliveryCursorCodec),
          ),
          deliveryCursorCodec,
          presentDelivery,
        ),
      ),
  );

  server.registerTool(
    "get_delivery",
    {
      description: "Get one delivery by id.",
      inputSchema: z.object({ delivery_id: z.string().min(1) }),
    },
    (input) =>
      runTool(deps, "get_delivery", "deliveries:read", async () =>
        presentDelivery(
          await deps.useCases.getDelivery.execute(deps.actor, asDeliveryID(input.delivery_id)),
        ),
      ),
  );

  server.registerTool(
    "publish_message",
    {
      description:
        "Publish a message to a destination or group. idempotency_key must be unique per actor and publish operation; re-sending the same key returns the existing message.",
      inputSchema: publishInputSchema,
    },
    (input) =>
      runTool(deps, "publish_message", "messages:publish", async () => {
        const target: PublishTarget =
          input.target.type === "destination"
            ? { type: "destination", destinationId: asDestinationID(input.target.id) }
            : { type: "group", groupId: asGroupID(input.target.id) };
        const output = await deps.useCases.publishMessage.execute(deps.actor, {
          target,
          content: input.message,
          idempotencyKey: asIdempotencyKey(input.idempotency_key),
        });
        return {
          message_id: output.messageId as string,
          delivery_ids: output.deliveryIds as readonly string[],
          reused: output.reused,
        };
      }),
  );

  server.registerTool(
    "create_group",
    {
      description: "Create a routing group.",
      inputSchema: createGroupInputSchema,
    },
    (input) =>
      runTool(deps, "create_group", "groups:manage", async () =>
        presentGroup(
          await deps.useCases.createGroup.execute(deps.actor, {
            name: input.name,
            description: input.description ?? null,
          }),
        ),
      ),
  );

  server.registerTool(
    "add_destination_to_group",
    {
      description: "Add a destination to a group.",
      inputSchema: membershipInputSchema,
    },
    (input) =>
      runTool(deps, "add_destination_to_group", "groups:manage", async () => {
        await deps.useCases.addDestinationToGroup.execute(
          deps.actor,
          asGroupID(input.group),
          asDestinationID(input.destination_id),
        );
        return { ok: true };
      }),
  );

  server.registerTool(
    "remove_destination_from_group",
    {
      description: "Remove a destination from a group.",
      inputSchema: membershipInputSchema,
    },
    (input) =>
      runTool(deps, "remove_destination_from_group", "groups:manage", async () => {
        await deps.useCases.removeDestinationFromGroup.execute(
          deps.actor,
          asGroupID(input.group),
          asDestinationID(input.destination_id),
        );
        return { ok: true };
      }),
  );

  return server;
}

/**
 * Builds a per-request MCP HTTP handler bound to one authenticated actor.
 * Host and Origin headers are validated before the SDK sees the request
 * (DNS-rebinding protection for a bearer-token API).
 */
export function createMcpHttpHandler(deps: McpHttpHandlerDeps) {
  const handler = createMcpHandler(() => createMcpServer(deps));
  return {
    fetch: (request: Request): Promise<Response> => {
      const rejected =
        hostHeaderValidationResponse(request, [...deps.allowedHostnames]) ??
        originValidationResponse(request, [...deps.allowedOriginHostnames]);
      return rejected !== undefined ? Promise.resolve(rejected) : handler.fetch(request);
    },
  };
}
