import { z } from "zod";
import { postUrlResponseSchema, postStatusSchema, tagNameSchema } from "./post-schema";

export const GRAPH_LATEST_POST_LIMIT = 50;
export const GRAPH_RANDOM_POST_LIMIT = 50;
export const GRAPH_TOTAL_POST_LIMIT = GRAPH_LATEST_POST_LIMIT + GRAPH_RANDOM_POST_LIMIT;

export const graphPostSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  url: postUrlResponseSchema,
  status: postStatusSchema,
  tags: z.array(tagNameSchema),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const graphResponseSchema = z.object({
  posts: z.array(graphPostSchema).max(GRAPH_TOTAL_POST_LIMIT),
});

export type GraphPost = z.infer<typeof graphPostSchema>;
export type GraphResponse = z.infer<typeof graphResponseSchema>;
