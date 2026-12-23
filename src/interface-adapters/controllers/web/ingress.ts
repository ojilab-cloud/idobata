import { Hono } from "hono";
import type { AppEnv } from "../../shared/http-context";
import { createWebRouter } from "./router";

/**
 * Human-only Web ingress. Cloudflare Access authenticates both human and
 * service identities at the shared perimeter, so the Web Adapter must reject
 * Service Token actors before reaching its management routes.
 */
export function createWebIngressRouter(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    const actor = c.get("actor");
    if (actor === null) {
      return c.text("Authentication required", 401);
    }
    if (actor.type !== "user") {
      return c.text("Human authentication required", 403);
    }
    return next();
  });
  app.route("/", createWebRouter());
  return app;
}
