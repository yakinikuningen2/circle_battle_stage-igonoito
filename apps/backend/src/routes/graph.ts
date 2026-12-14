import { Hono } from "hono";
import { runWithNodeDb, type DbRunner } from "../db/client";
import {
  createDrizzleGraphRepository,
  createGraphService,
  type GraphService,
} from "../services/graph-service";
import type { BackendAppEnv, BackendBindings } from "../types/bindings";

export interface GraphRouteDeps {
  graphService?: GraphService;
  resolveDbRunner?: (env: BackendBindings | undefined) => DbRunner;
}

export const createGraphRoutes = (
  graphServiceOrDeps?: GraphService | GraphRouteDeps,
): Hono<BackendAppEnv> => {
  const deps: GraphRouteDeps =
    graphServiceOrDeps && "getGraph" in graphServiceOrDeps
      ? { graphService: graphServiceOrDeps }
      : (graphServiceOrDeps ?? {});
  const routes = new Hono<BackendAppEnv>();

  routes.get("/", async (c) => {
    if (deps.graphService) {
      const payload = await deps.graphService.getGraph();
      return c.json(payload, 200);
    }

    const runWithDb = deps.resolveDbRunner ? deps.resolveDbRunner(c.env) : runWithNodeDb;
    const payload = await runWithDb((db) =>
      createGraphService(createDrizzleGraphRepository(() => db)).getGraph(),
    );
    return c.json(payload, 200);
  });

  return routes;
};

export const graphRoutes = createGraphRoutes();
