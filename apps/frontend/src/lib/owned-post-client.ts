import {
  postResponseSchema,
  postTeamSchema,
  type PostResponse,
  type PostTeam,
} from "@logeek/shared";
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

export type TeamEditFields = { teamName: string; teamMembers: string };

export function teamEditFields(team: EditablePost["team"]): TeamEditFields {
  return { teamName: team?.name ?? "", teamMembers: team?.members.join("\n") ?? "" };
}

export function buildTeamEditPatch(
  original: EditablePost["team"],
  draft: TeamEditFields,
): { ok: true; patch: Pick<EditablePost, "team"> } | { ok: false; message: string } {
  const initial = teamEditFields(original);
  if (draft.teamName === initial.teamName && draft.teamMembers === initial.teamMembers)
    return { ok: true, patch: {} };
  const name = draft.teamName.trim();
  const members = draft.teamMembers
    .split(/\r?\n/)
    .map((row) => row.trim())
    .filter(Boolean);
  let team: PostTeam | null = null;
  if (name || members.length) {
    const parsed = postTeamSchema.safeParse({ name, members });
    if (!parsed.success)
      return {
        ok: false,
        message: parsed.error.issues[0]?.message ?? "チーム情報を確認してください。",
      };
    team = parsed.data;
  }
  return {
    ok: true,
    patch: JSON.stringify(team) === JSON.stringify(original ?? null) ? {} : { team },
  };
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
