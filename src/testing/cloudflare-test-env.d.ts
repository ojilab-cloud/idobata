declare namespace Cloudflare {
  interface Env {
    readonly DELIVERY_QUEUE: Queue<
      import("../frameworks/cloudflare/delivery-queue").DeliveryQueueMessage
    >;
    readonly DB: D1Database;
    readonly OAUTH_KV_V2: KVNamespace;
    readonly TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
  }
}
