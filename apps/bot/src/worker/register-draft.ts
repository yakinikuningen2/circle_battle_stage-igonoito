import {
  createPostInputSchema,
  postTeamSchema,
  TEAM_MEMBER_LIMIT,
  TEAM_NAME_MAX_LENGTH,
} from "@logeek/shared";
import { z } from "zod";
import { BUTTON_STYLE, DISCORD_COMPONENT_TYPE, TEXT_INPUT_STYLE } from "./discord-types";

const TTL_MS = 15 * 60 * 1000;
const snowflake = z.string().regex(/^[1-9][0-9]{0,19}$/);
const contextSchema = z.object({
  owner: snowflake,
  application: snowflake,
  guild: snowflake,
  channel: snowflake,
});
export type DraftOwner = z.infer<typeof contextSchema>;
const draftSchema = z.object({
  input: createPostInputSchema,
  revision: z.number().int().nonnegative(),
});
type DraftView = z.infer<typeof draftSchema>;
type Stored = { owner: DraftOwner; expires: number; state: DraftView | null };
const requestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("create"), owner: contextSchema, input: createPostInputSchema }),
  z.object({
    op: z.enum(["open", "finish", "cancel", "remove"]),
    owner: contextSchema,
    revision: z.number().int().nonnegative(),
  }),
  z.object({
    op: z.literal("add"),
    owner: contextSchema,
    revision: z.number().int().nonnegative(),
    name: z.string().max(TEAM_NAME_MAX_LENGTH),
  }),
]);
type DraftRequest = z.infer<typeof requestSchema>;
interface DraftState {
  storage: {
    get<T>(key: string): Promise<T | undefined>;
    put<T>(key: string, value: T): Promise<void>;
    setAlarm(when: number): Promise<void>;
    deleteAll(): Promise<void>;
  };
  blockConcurrencyWhile<T>(f: () => Promise<T>): Promise<T>;
}
export interface RegisterDraftBinding {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(input: string, init: RequestInit): Promise<Response> };
}

// Private Worker binding. Never stores interaction tokens. Clears the names
// and work fields on submission, cancellation, or the 15-minute deadline.
export class RegisterDraft {
  constructor(private readonly ctx: DraftState) {}

  async fetch(req: Request) {
    const parsed = requestSchema.safeParse(await req.json().catch(() => null));
    if (req.method !== "POST" || !parsed.success) return new Response(null, { status: 400 });
    const action = parsed.data;
    return this.ctx.blockConcurrencyWhile(async () => {
      const stored = await this.ctx.storage.get<Stored>("draft");
      const now = Date.now();
      if (!stored) {
        if (
          action.op !== "create" ||
          !action.input.team ||
          action.input.authorDiscordId !== action.owner.owner
        )
          return new Response(null, { status: 404 });
        const state = { input: action.input, revision: 0 };
        const expires = now + TTL_MS;
        await this.ctx.storage.setAlarm(expires);
        await this.ctx.storage.put("draft", { owner: action.owner, state, expires });
        return Response.json(state);
      }
      if (
        stored.expires <= now ||
        !stored.state ||
        stored.owner.owner !== action.owner.owner ||
        stored.owner.guild !== action.owner.guild ||
        stored.owner.channel !== action.owner.channel ||
        stored.owner.application !== action.owner.application
      )
        return new Response(null, { status: 404 });
      const state = stored.state;
      if (action.op === "create") return Response.json(state);
      if (action.revision !== state.revision) return new Response(null, { status: 409 });
      if (action.op === "open") return Response.json(state);
      if (action.op === "finish" || action.op === "cancel") {
        await this.ctx.storage.put("draft", { ...stored, state: null });
        return action.op === "finish" ? Response.json(state) : new Response(null, { status: 204 });
      }
      const team = state.input.team;
      if (!team) return new Response(null, { status: 404 });
      const members = [...team.members];
      if (action.op === "add") {
        if (
          !validTeamText(action.name) ||
          members.includes(action.name.trim()) ||
          members.length >= TEAM_MEMBER_LIMIT
        )
          return new Response(null, { status: 422 });
        members.push(action.name.trim());
      } else {
        if (!members.length) return new Response(null, { status: 409 });
        members.pop();
      }
      const next = postTeamSchema.safeParse({ name: team.name, members });
      if (!next.success) return new Response(null, { status: 422 });
      const newState = { input: { ...state.input, team: next.data }, revision: state.revision + 1 };
      await this.ctx.storage.put("draft", { ...stored, state: newState });
      return Response.json(newState);
    });
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

export const validTeamText = (name: string) =>
  !/(?:<#\d+>|@(here|everyone)\b)/i.test(name) &&
  postTeamSchema.safeParse({ name, members: [] }).success;

export async function draftAction(binding: RegisterDraftBinding, id: string, body: DraftRequest) {
  const response = await binding
    .get(binding.idFromName(id))
    .fetch("https://register-draft.invalid/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(1400),
    });
  if (response.status === 204) return { status: 204, view: null };
  if (!response.ok) return { status: response.status, view: null };
  const payload = draftSchema.safeParse(await response.json());
  return payload.success ? { status: 200, view: payload.data } : { status: 502, view: null };
}

const prefix = "reg-draft:";
export const memberField = "member-name";
export function parseDraftId(value: string) {
  const m = /^reg-draft:(add|name|remove|finish|cancel):([1-9][0-9]{0,19}):([0-9]{1,7})$/.exec(
    value,
  );
  if (!m?.[1] || !m[2] || !m[3]) return null;
  const action = m[1];
  if (
    action !== "add" &&
    action !== "name" &&
    action !== "remove" &&
    action !== "finish" &&
    action !== "cancel"
  )
    return null;
  return { action, id: m[2], revision: Number(m[3]) } as const;
}
const escape = (name: string) => name.replace(/[\\*_~|()[\]<>{}#+!@\x60]/g, "\\$&");

export function draftPanel(id: string, view: DraftView) {
  const team = view.input.team!;
  const button = (action: string, label: string, style: number, disabled = false) => ({
    type: DISCORD_COMPONENT_TYPE.BUTTON,
    custom_id: prefix + action + ":" + id + ":" + view.revision,
    label,
    style,
    disabled,
  });
  return {
    content: [
      "チーム作品の登録（まだ公開されていません）",
      "チーム名： " + escape(team.name),
      "チームメンバー：" + (team.members.length ? "" : " なし"),
      ...team.members.map((name) => "・" + escape(name)),
      "掲載許可を得た表示名だけを追加してください。登録後は作品ページに表示されます。",
    ].join("\n"),
    allowed_mentions: { parse: [] },
    components: [
      {
        type: DISCORD_COMPONENT_TYPE.ACTION_ROW,
        components: [
          button(
            "add",
            "＋ メンバーを追加",
            BUTTON_STYLE.SECONDARY,
            team.members.length >= TEAM_MEMBER_LIMIT,
          ),
          button("remove", "最後の1人を削除", BUTTON_STYLE.SECONDARY, !team.members.length),
          button("finish", "作品を登録", BUTTON_STYLE.PRIMARY),
          button("cancel", "キャンセル", BUTTON_STYLE.SECONDARY),
        ],
      },
    ],
  };
}

export function memberModal(id: string, revision: number) {
  return {
    title: "チームメンバーを追加",
    custom_id: prefix + "name:" + id + ":" + revision,
    components: [
      {
        type: DISCORD_COMPONENT_TYPE.LABEL,
        label: "掲載する表示名",
        component: {
          type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
          custom_id: memberField,
          style: TEXT_INPUT_STYLE.SHORT,
          required: true,
          max_length: TEAM_NAME_MAX_LENGTH,
        },
      },
    ],
  };
}
