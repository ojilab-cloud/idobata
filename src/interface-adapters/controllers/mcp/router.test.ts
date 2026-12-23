import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { NOOP_LOGGER } from "../../../application/ports/logger";
import type { BrokerScope } from "../../../application/security/actor-context";
import { createUseCases } from "../../../application/use-cases";
import { makeActor, uniqueIdempotencyKey } from "../../../testing/builders";
import {
  FakeClock,
  FakeDeliveryQueue,
  FakeRepositories,
  repositoryDeps,
} from "../../../testing/fakes";
import { createMcpHttpHandler } from "./router";

type Harness = {
  readonly client: Client;
  readonly repository: FakeRepositories;
  readonly useCases: ReturnType<typeof createUseCases>;
  readonly actor: ReturnType<typeof makeActor>;
};

const openClients: Client[] = [];

async function setup(scopes?: readonly BrokerScope[]): Promise<Harness> {
  const repository = new FakeRepositories();
  const queue = new FakeDeliveryQueue();
  const clock = new FakeClock();
  const useCases = createUseCases({ ...repositoryDeps(repository), queue, clock });
  const actor = makeActor(scopes);
  const handler = createMcpHttpHandler({
    actor,
    useCases,
    log: NOOP_LOGGER,
    allowedHostnames: ["test.local"],
    allowedOriginHostnames: ["test.local"],
  });

  const transport = new StreamableHTTPClientTransport(new URL("https://test.local/mcp"), {
    fetch: (url, init) => {
      const headers = new Headers(init?.headers);
      headers.set("Host", "test.local");
      headers.set("Origin", "https://test.local");
      return handler.fetch(new Request(url, { ...init, headers }));
    },
  });
  const client = new Client(
    { name: "notification-broker-test", version: "1.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  await client.connect(transport);
  openClients.push(client);
  return { client, repository, useCases, actor };
}

afterEach(async () => {
  await Promise.allSettled(openClients.splice(0).map((client) => client.close()));
});

describe("MCP v2 handler", () => {
  it("negotiates the current protocol and exposes the broker tool set", async () => {
    const { client } = await setup();
    expect(client.getServerVersion()).toEqual({ name: "idobata", version: "0.1.0" });
    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name);

    expect(names).toContain("list_destinations");
    expect(names).toContain("list_group_members");
    expect(names).toContain("publish_message");
    expect(names).not.toContain("register_destination");
    expect(names).not.toContain("disable_destination");
  });

  it("publishes through an MCP tool and returns structured content", async () => {
    const { client, useCases, actor, repository } = await setup();
    const destination = await useCases.registerDestination.execute(actor, {
      name: "mcp-dest",
      transportKind: "webhook",
      config: { url: "https://example.invalid/hook" },
    });
    const key = uniqueIdempotencyKey();

    const result = await client.callTool({
      name: "publish_message",
      arguments: {
        target: { type: "destination", id: destination.id },
        message: { text: "hello" },
        idempotency_key: key,
      },
    });

    expect(result.isError).not.toBe(true);
    const output = result.structuredContent as {
      readonly message_id: string;
      readonly delivery_ids: readonly string[];
      readonly reused: boolean;
    };
    expect(output.message_id).toMatch(/^msg_/);
    expect(output.delivery_ids).toHaveLength(1);
    expect(output.reused).toBe(false);
    expect(repository.messages.size).toBe(1);
  });

  it("reports authorization failures as tool errors", async () => {
    const { client } = await setup(["destinations:read"]);
    const result = await client.callTool({ name: "list_groups", arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ code: "authorization_failed" });
  });

  it("paginates group members explicitly instead of truncating get_group", async () => {
    const { client, useCases, actor } = await setup();
    const group = await useCases.createGroup.execute(actor, { name: "ops", description: null });
    for (let index = 0; index < 3; index++) {
      const destination = await useCases.registerDestination.execute(actor, {
        name: `d-${index}`,
        transportKind: "webhook",
        config: { url: `https://example.invalid/${index}` },
      });
      await useCases.addDestinationToGroup.execute(actor, group.id, destination.id);
    }

    const first = await client.callTool({
      name: "list_group_members",
      arguments: { group: group.id, limit: 2 },
    });
    const firstPage = first.structuredContent as {
      readonly items: readonly { readonly id: string }[];
      readonly next_cursor: string | null;
      readonly has_more: boolean;
    };
    expect(firstPage.items).toHaveLength(2);
    expect(firstPage.has_more).toBe(true);
    expect(firstPage.next_cursor).not.toBeNull();

    const second = await client.callTool({
      name: "list_group_members",
      arguments: { group: group.id, limit: 2, cursor: firstPage.next_cursor },
    });
    const secondPage = second.structuredContent as {
      readonly items: readonly { readonly id: string }[];
      readonly has_more: boolean;
    };
    expect(secondPage.items).toHaveLength(1);
    expect(secondPage.has_more).toBe(false);
  });

  it("rejects untrusted Host or Origin before MCP parsing", async () => {
    const repository = new FakeRepositories();
    const queue = new FakeDeliveryQueue();
    const clock = new FakeClock();
    const actor = makeActor();
    const handler = createMcpHttpHandler({
      actor,
      useCases: createUseCases({ ...repositoryDeps(repository), queue, clock }),
      log: NOOP_LOGGER,
      allowedHostnames: ["broker.example"],
      allowedOriginHostnames: ["broker.example"],
    });

    const badHost = await handler.fetch(
      new Request("https://evil.example/mcp", {
        method: "POST",
        headers: { Host: "evil.example", Origin: "https://broker.example" },
        body: "{}",
      }),
    );
    expect(badHost.status).toBe(403);

    const badOrigin = await handler.fetch(
      new Request("https://broker.example/mcp", {
        method: "POST",
        headers: { Host: "broker.example", Origin: "https://evil.example" },
        body: "{}",
      }),
    );
    expect(badOrigin.status).toBe(403);
  });
});
