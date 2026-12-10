import { Hono } from "hono";
import { defaultGraphService, type GraphService } from "../services/graph-service";

export const createGraphRoutes = (graphService: GraphService = defaultGraphService): Hono => {
  const routes = new Hono();

  routes.get("/", async (c) => {
    const payload = await graphService.getGraph();
    return c.json(payload, 200);
  });

  return routes;
};

export const graphRoutes = createGraphRoutes();
