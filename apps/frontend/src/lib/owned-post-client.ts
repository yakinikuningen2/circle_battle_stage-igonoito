import { postResponseSchema, type PostResponse, type PostTeam } from "@logeek/shared";
import { makeLogAuthClient, sessionChangeKey } from "./log-auth-client";

export type EditablePost = Pick<PostResponse, "title" | "comment" | "url"> & {
  team?: PostTeam | null;
};
export type LoadResult = EditablePost | "unavailable" | null;
export type SaveFailure =
  "relogin" | "denied" | "not-found" | "input" | "not-saved" | "unconfirmed";

const options = { cache: "no-store", credentials: "same-origin", redirect: "error" } as const;
const endpoint = (id: string) => "/api/me/posts/" + encodeURIComponent(id);
function readPost(raw: unknown, id: string): PostResponse | null {
  const parsed = postResponseSchema.safeParse(raw);
  if (!parsed.success || parsed.data.id.toLowerCase() !== id.toLowerCase()) return null;
  return parsed.data;
}

export function editablePostFields({ title, comment, url, team }: PostResponse): EditablePost {
  return { title, comment, url, ...(team ? { team } : {}) };
}

function notifyHeader() {
  // Reuse LOG's existing storage signal to re-read the server session; send no identity.
  if (typeof window !== "undefined" && typeof StorageEvent !== "undefined")
    window.dispatchEvent(new StorageEvent("storage", { key: sessionChangeKey }));
}

export async function loadOwnedPostForEditing(
  id: string,
  signal: AbortSignal,
): Promise<LoadResult> {
  try {
    const response = await fetch(endpoint(id), {
      ...options,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (response.status === 401 || response.status === 403) {
      const data = await response.json().catch(() => null);
      if (!signal.aborted && data?.code === "reauthenticate") notifyHeader();
      return null;
    }
    if (response.status === 404) return null;
    if (response.status === 200) {
      const post = readPost(await response.json(), id);
      if (post) return editablePostFields(post);
    }
  } catch {
    // Leave the public page unchanged unless we can confirm a signed-in session.
  }
  if (signal.aborted) return null;
  try {
    return (await makeLogAuthClient().session(signal)).authenticated ? "unavailable" : null;
  } catch {
    return null;
  }
}

export async function saveOwnedPostForEditing(
  id: string,
  change: Partial<EditablePost>,
): Promise<{ post: PostResponse } | SaveFailure> {
  try {
    const response = await fetch(endpoint(id), {
      ...options,
      method: "PATCH",
      signal: AbortSignal.timeout(20_000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(change),
    });
    const data = await response.json().catch(() => null);
    if (response.status === 200) {
      const post = readPost(data, id);
      return post ? { post } : "unconfirmed";
    }
    if (response.status === 401 || response.status === 403) {
      if (response.status === 401 || data?.code === "reauthenticate") {
        notifyHeader();
        return "relogin";
      }
      return "denied";
    }
    if (response.status === 404) return "not-found";
    if ([400, 413, 422].includes(response.status)) return "input";
    if (response.status === 503 && data?.code === "not-saved") return "not-saved";
  } catch {
    // A lost reply is not evidence the write failed.
  }
  return "unconfirmed";
}
