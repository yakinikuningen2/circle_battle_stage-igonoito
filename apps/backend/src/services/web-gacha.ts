import {
  gachaStateSchema,
  webGachaPool,
  type Challenger,
  type Draw,
  type GachaState,
  type WebGachaDraft,
} from "@logeek/shared";
import { eq, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { gachaPlayers } from "../db/schema";
import { AppError } from "../errors/app-error";

export const staleWebGacha = () =>
  new AppError({
    statusCode: 409,
    code: "CONFLICT",
    message: "お題の期限が切れたか、挑戦状態が変わりました。もう一度引いてください。",
  });
const random = <T>(choices: readonly T[]) => choices[Math.floor(Math.random() * choices.length)]!;
export function prepareWebGacha(state: GachaState): WebGachaDraft {
  if (state.active)
    throw new AppError({
      statusCode: 409,
      code: "CONFLICT",
      message: "すでに開発中の挑戦があります。Discordの /challenge で確認してください。",
    });
  const last = state.history[0];
  const draw: Draw = {
    id: crypto.randomUUID(),
    level: "easy", // The persisted schema predates Web; this is not a difficulty selector.
    theme: random(webGachaPool.theme),
    format: random(webGachaPool.format),
    rule: random(webGachaPool.rule),
  };
  return {
    draw,
    previous: last?.id ?? null,
    previousConsumed: last?.consumed === true,
    completedPostId: state.completedPostId,
  };
}

export function decideWebGacha(
  state: GachaState,
  draft: WebGachaDraft,
  person: Challenger,
  now: Date,
) {
  if (state.active?.id === draft.draw.id)
    return { active: state.active, history: state.history, started: false };
  const last = state.history[0];
  if (
    state.active ||
    (last?.id ?? null) !== draft.previous ||
    (last?.consumed === true) !== draft.previousConsumed ||
    state.completedPostId !== draft.completedPostId ||
    state.history.some(({ id }) => id === draft.draw.id)
  )
    throw staleWebGacha();
  return {
    active: { ...draft.draw, challenger: person, startedAt: now.toISOString(), endsAt: null },
    history: [draft.draw, ...state.history].slice(0, 10),
    started: true,
  };
}

export async function startWebGacha(
  db: Database,
  discordId: string,
  draft: WebGachaDraft,
  person: Challenger,
) {
  const where = eq(gachaPlayers.discordId, discordId);
  return db.transaction(async (tx) => {
    await tx.insert(gachaPlayers).values({ discordId }).onConflictDoNothing();
    const [row] = await tx.select().from(gachaPlayers).where(where).for("update");
    const result = decideWebGacha(gachaStateSchema.parse(row), draft, person, new Date());
    if (result.started) {
      await tx
        .update(gachaPlayers)
        .set({
          active: result.active,
          history: result.history,
          completedPostId: null,
          starts: sql`${gachaPlayers.starts} + 1`,
        })
        .where(where);
    }
    return result;
  });
}
