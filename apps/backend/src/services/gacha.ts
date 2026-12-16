import type { WebDraft } from "./web-gacha-draft";
import {
  type Challenger,
  publicChallengeSchema,
  drawGachaPrompt,
  gachaStateSchema,
  type Draw,
  type GachaAction,
  type GachaState,
  type Prompt,
} from "@logeek/shared";
import { eq, sql, isNotNull, desc } from "drizzle-orm";
import type { Database } from "../db/client";
import { gachaPlayers } from "../db/schema";
import { AppError } from "../errors/app-error";

const stale = () =>
  new AppError({
    statusCode: 409,
    code: "CONFLICT",
    message: "挑戦状態が変わりました。最新のお題を確認してください。",
  });

export function transition(state: GachaState, action: GachaAction, now: Date): GachaState {
  if (action.type === "retire") {
    if (state.active?.id !== action.id) throw stale();
    // Invalidate the original start buttons as well as the retire confirmation.
    return {
      ...state,
      active: null,
      history: state.history.map((draw, i) =>
        i === 0 ? { ...draw, id: crypto.randomUUID() } : draw,
      ),
    };
  }
  if (state.active) throw stale();
  const previous = state.history[0];
  if (action.type === "start") {
    if (state.completedPostId || !previous || previous.consumed || previous.id !== action.id)
      throw stale();
    return {
      ...state,
      active: {
        ...previous,
        id: crypto.randomUUID(),
        startedAt: now.toISOString(),
        endsAt: action.minutes
          ? new Date(now.getTime() + action.minutes * 60000).toISOString()
          : null,
      },
      completedPostId: null,
    };
  }
  if (
    action.type === "draw" &&
    ((previous?.id ?? null) !== action.previous || (!previous && action.locked.length))
  )
    throw stale();
  const effectiveLevel =
    action.type === "draw" && previous && action.locked.includes("rule")
      ? previous.level
      : action.level;
  const draw: Draw = {
    id: crypto.randomUUID(),
    ...drawGachaPrompt({
      previous,
      level: effectiveLevel,
      locked: action.type === "draw" ? action.locked : [],
    }),
  };
  return { history: [draw, ...state.history].slice(0, 10), active: null, completedPostId: null };
}

export async function readGacha(
  db: Database,
  discordId: string,
  mutation?: { action: GachaAction; interactionId: string; challenger?: Challenger },
): Promise<GachaState> {
  const where = eq(gachaPlayers.discordId, discordId);
  if (!mutation) {
    const [row] = await db.select().from(gachaPlayers).where(where);
    return row ? gachaStateSchema.parse(row) : { history: [], active: null, completedPostId: null };
  }
  return db.transaction(async (tx) => {
    await tx.insert(gachaPlayers).values({ discordId }).onConflictDoNothing();
    const [row] = await tx.select().from(gachaPlayers).where(where).for("update");
    const { action, interactionId } = mutation;
    // Discord snowflakes identify redelivery and delayed requests across workers.
    if (row.lastInteractionId === interactionId) return gachaStateSchema.parse(row);
    if (row.lastInteractionId && BigInt(row.lastInteractionId) > BigInt(interactionId))
      throw stale();
    const next = transition(gachaStateSchema.parse(row), action, new Date());
    if (action.type === "start" && next.active && mutation.challenger)
      next.active.challenger = mutation.challenger;
    await tx
      .update(gachaPlayers)
      .set({
        ...next,
        lastInteractionId: interactionId,
        ...(action.type === "start" ? { starts: sql`${gachaPlayers.starts} + 1` } : {}),
      })
      .where(where);
    return next;
  });
}

// The draw is authenticated by the LOG API and pinned to the previously read
// state. Reusing the draw ID as the Web challenge ID makes a retry safe.
export function transitionWebStart(
  state: GachaState,
  draft: WebDraft,
  challenger: Challenger,
  now: Date,
): { state: GachaState; started: boolean } {
  if (state.active?.id === draft.draw.id) return { state, started: false };
  const latest = state.history[0];
  if (
    state.active ||
    (latest?.id ?? null) !== draft.previous ||
    Boolean(latest?.consumed) !== draft.previousConsumed ||
    state.completedPostId !== draft.completedPostId ||
    state.history.some(({ id }) => id === draft.draw.id)
  )
    throw stale();

  const next = transition(
    { ...state, history: [draft.draw, ...state.history].slice(0, 10), completedPostId: null },
    { type: "start", id: draft.draw.id, minutes: null },
    now,
  );
  if (!next.active) throw new Error("Challenge invariant");
  return {
    state: { ...next, active: { ...next.active, id: draft.draw.id, challenger } },
    started: true,
  };
}

export async function startWebChallenge(
  db: Database,
  discordId: string,
  draft: WebDraft,
  challenger: Challenger,
  confirmedDisplayName: string,
) {
  const where = eq(gachaPlayers.discordId, discordId);
  return db.transaction(async (tx) => {
    await tx.insert(gachaPlayers).values({ discordId }).onConflictDoNothing();
    const [row] = await tx.select().from(gachaPlayers).where(where).for("update");
    const { state, started } = transitionWebStart(
      gachaStateSchema.parse(row),
      draft,
      challenger,
      new Date(),
    );
    if (!state.active) throw new Error("Challenge invariant");
    if (started) {
      if (challenger.displayName !== confirmedDisplayName)
        throw new AppError({
          statusCode: 409,
          code: "CONFLICT",
          message: "Discordの表示名が変わりました。もう一度引き直してください。",
        });
      await tx
        .update(gachaPlayers)
        .set({ ...state, starts: sql`${gachaPlayers.starts} + 1` })
        .where(where);
    }
    return { active: state.active, started };
  });
}

export async function retireWebChallenge(
  db: Database,
  ownerDiscordId: string,
  challengeId: string,
) {
  const where = eq(gachaPlayers.discordId, ownerDiscordId);
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(gachaPlayers).where(where).for("update");
    if (!row) throw stale();
    const state = transition(
      gachaStateSchema.parse(row),
      { type: "retire", id: challengeId },
      new Date(),
    );
    await tx.update(gachaPlayers).set(state).where(where);
  });
}

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

export async function lockChallenge(
  tx: Transaction,
  discordId: string,
  challengeId: string,
): Promise<Prompt> {
  const [row] = await tx
    .select({ active: gachaPlayers.active })
    .from(gachaPlayers)
    .where(eq(gachaPlayers.discordId, discordId))
    .for("update");
  if (!row?.active || row.active.id !== challengeId) {
    const message =
      "指定した挑戦は終了または変更されています。/challenge で確認してから登録し直してください。";
    throw new AppError({
      statusCode: 400,
      code: "BAD_REQUEST",
      message,
      details: { challengeId: [message] },
    });
  }
  const { theme, format, rule, level } = row.active;
  return { theme, format, rule, level };
}

export async function completeChallenge(tx: Transaction, discordId: string, postId: string) {
  await tx
    .update(gachaPlayers)
    .set({
      active: null,
      completedPostId: postId,
      // The post FK can be cleared by deletion. Invalidate the consumed draw independently.
      history: sql`jsonb_set(${gachaPlayers.history},'{0,consumed}','true'::jsonb,true)`,
    })
    .where(eq(gachaPlayers.discordId, discordId));
}

export async function listChallenges(db: Database) {
  const rows = await db
    .select({ active: gachaPlayers.active })
    .from(gachaPlayers)
    .where(isNotNull(gachaPlayers.active))
    .orderBy(desc(sql`${gachaPlayers.active}->>'startedAt'`));
  return rows.map(({ active }) =>
    publicChallengeSchema.parse({
      ...active,
      displayName: active?.challenger?.displayName ?? "メンバー",
    }),
  );
}

// Resolve the Discord CDN path only for a currently active challenge. Never expose the owner's ID.
export async function challengeAvatar(db: Database, id: string) {
  const [row] = await db
    .select({ discordId: gachaPlayers.discordId, active: gachaPlayers.active })
    .from(gachaPlayers)
    .where(sql`${gachaPlayers.active} is not null and ${gachaPlayers.active}->>'id' = ${id}`);
  if (!row?.active) return null;
  const profile = row.active.challenger;
  if (!profile?.avatar)
    return (
      "https://cdn.discordapp.com/embed/avatars/" +
      Number((BigInt(row.discordId) >> 22n) % 6n) +
      ".png"
    );
  const prefix = profile.guildId
    ? "guilds/" + profile.guildId + "/users/" + row.discordId + "/avatars"
    : "avatars/" + row.discordId;
  return "https://cdn.discordapp.com/" + prefix + "/" + profile.avatar + ".png?size=128";
}
