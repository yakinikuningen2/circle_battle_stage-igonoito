import {
  postIdSchema,
  postTeamSchema,
  TEAM_MEMBER_LIMIT,
  TEAM_NAME_MAX_LENGTH,
  type PostTeam,
  type Prompt,
} from "@logeek/shared";
import { z } from "zod";
import { BUTTON_STYLE, DISCORD_COMPONENT_TYPE, EPHEMERAL_FLAG } from "./discord-types";

export const TEAM_BUTTON_PREFIX = "reg-team:";
export const TEAM_MODAL_PREFIX = "reg-team-modal:";
const TEAM_TTL_MS = 15 * 60 * 1000;
const teamTitle = "チーム作品の登録確認";
const consent =
  "チーム名とメンバーの表示名は作品ページに公開されます。掲載許可を得た名前だけを入力してください。メンバーのログインやアカウント登録は不要です。";
const snowflake = z.string().regex(/^[1-9][0-9]{0,19}$/);
const utf8 = new TextEncoder();
const noPings = { parse: [] };
type Mode = "y" | "n" | "t";
type TeamContext = { application: string; guild: string; channel: string; owner: string };
type Choice = { mode: Mode; challenge: string; expires: string; messageId?: string };

export const teamRegisterOptions = [
  {
    name: "team",
    type: 3,
    description: "チーム名（任意・作品ページに公開）",
    required: false,
    max_length: TEAM_NAME_MAX_LENGTH,
  },
  {
    name: "members",
    type: 3,
    description: "掲載許可を得た表示名をカンマ区切り（任意・10名まで、各50文字）",
    required: false,
    max_length: 550,
  },
] as const;

export function parseTeamOptions(options: Array<{ name: string; value?: unknown }> = []) {
  const team = options.filter((o) => o.name === "team");
  const members = options.filter((o) => o.name === "members");
  if (team.length === 0 && members.length === 0) return { ok: true, team: undefined } as const;
  if (
    team.length !== 1 ||
    typeof team[0]?.value !== "string" ||
    members.length > 1 ||
    (members.length && (typeof members[0]?.value !== "string" || members[0].value.length > 550))
  )
    return { ok: false } as const;
  const forbiddenMention = /(?:<#\d+>|@(here|everyone)\b)/i;
  if (
    forbiddenMention.test(team[0].value) ||
    (typeof members[0]?.value === "string" && forbiddenMention.test(members[0].value))
  )
    return { ok: false } as const;
  const result = postTeamSchema.safeParse({
    name: team[0].value,
    members:
      typeof members[0]?.value === "string" && members[0].value.trim()
        ? members[0].value.split(/[,、，]/).map((n) => n.trim())
        : [],
  });
  return result.success ? ({ ok: true, team: result.data } as const) : ({ ok: false } as const);
}

export function parseTeamChoice(customId: string, prefix: string, now: number): Choice | null {
  if (!customId.startsWith(prefix) || customId.length > 100) return null;
  const fields = customId.slice(prefix.length).split(":");
  const [mode, challenge, expires, messageId] = fields;
  if (
    fields.length !== (prefix === TEAM_BUTTON_PREFIX ? 3 : 4) ||
    !(
      (mode === "t" && challenge === "-") ||
      ((mode === "y" || mode === "n") && postIdSchema.safeParse(challenge).success)
    ) ||
    !expires ||
    !/^[0-9a-z]{1,10}$/.test(expires) ||
    (prefix === TEAM_MODAL_PREFIX && !snowflake.safeParse(messageId).success)
  )
    return null;
  const expiry = Number.parseInt(expires, 36);
  if (
    expiry <= now ||
    expiry > now + TEAM_TTL_MS ||
    !challenge ||
    (mode !== "t" && mode !== "y" && mode !== "n")
  )
    return null;
  return { mode, challenge, expires, messageId };
}

// Display readable plain text without interpreting user-supplied Markdown. Escape
// reversibly for proof verification; labels remain fixed and are never user input.
const escapeDisplay = (value: string) => value.replace(/[\\*_`~|[\]()<>{}#:+.!@-]/g, "\\$&");
const unescapeDisplay = (value: string) => value.replace(/\\(.)/gu, "$1");
const fieldsFor = (team: PostTeam) => [
  { name: "チーム名", value: escapeDisplay(team.name) },
  ...team.members.map((member, i) => ({
    name: "メンバー " + (i + 1),
    value: escapeDisplay(member),
  })),
];
const proofBytes = (
  ctx: TeamContext,
  team: PostTeam,
  choice: Pick<Choice, "challenge" | "expires">,
) =>
  utf8.encode(
    JSON.stringify([
      "logeek:discord-team-register:v1",
      ctx.application,
      ctx.guild,
      ctx.channel,
      ctx.owner,
      choice.challenge,
      choice.expires,
      team.name,
      team.members,
    ]),
  );
const hmac = (secret: string) =>
  crypto.subtle.importKey("raw", utf8.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
const buttonId = (choice: Choice) =>
  TEAM_BUTTON_PREFIX + [choice.mode, choice.challenge, choice.expires].join(":");
export const teamModalId = (choice: Choice, messageId: string) =>
  TEAM_MODAL_PREFIX + [choice.mode, choice.challenge, choice.expires, messageId].join(":");

export async function buildTeamPreview(
  ctx: TeamContext,
  team: PostTeam,
  active: (Prompt & { id: string }) | null,
  now: number,
  secret: string,
) {
  const scope = { challenge: active?.id ?? "-", expires: (now + TEAM_TTL_MS).toString(36) };
  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmac(secret),
    proofBytes(ctx, team, scope),
  );
  const hex = Array.from(new Uint8Array(signature), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const button = (mode: Mode, label: string, style: number) => ({
    type: DISCORD_COMPONENT_TYPE.BUTTON,
    style,
    label,
    custom_id: buttonId({ mode, ...scope }),
  });
  return {
    content: active
      ? consent + `\n挑戦中のお題：${active.theme} × ${active.format} × ${active.rule}`
      : consent,
    embeds: [{ title: teamTitle, fields: fieldsFor(team), footer: { text: "確認ID: " + hex } }],
    components: [
      {
        type: DISCORD_COMPONENT_TYPE.ACTION_ROW,
        components: active
          ? [
              button("y", "このお題の作品として登録（挑戦を完了）", BUTTON_STYLE.PRIMARY),
              button("n", "お題を付けずに登録（挑戦は続ける）", BUTTON_STYLE.SECONDARY),
            ]
          : [button("t", "チーム作品として登録", BUTTON_STYLE.PRIMARY)],
      },
    ],
    flags: EPHEMERAL_FLAG,
    allowed_mentions: noPings,
  };
}

const source = z.object({
  id: snowflake,
  channel_id: snowflake,
  guild_id: snowflake.optional(),
  application_id: snowflake.nullish(),
  flags: z.number().int().nonnegative(),
  author: z.object({ id: snowflake, bot: z.literal(true) }),
  interaction_metadata: z
    .object({ type: z.literal(2), user: z.object({ id: snowflake }) })
    .optional(),
  embeds: z.tuple([
    z.object({
      title: z.literal(teamTitle),
      footer: z.object({ text: z.string().regex(/^確認ID: [0-9a-f]{64}$/) }),
      fields: z
        .array(z.object({ name: z.string(), value: z.string().max(TEAM_NAME_MAX_LENGTH * 2) }))
        .min(1)
        .max(TEAM_MEMBER_LIMIT + 1),
    }),
  ]),
  components: z.tuple([
    z.object({
      type: z.literal(DISCORD_COMPONENT_TYPE.ACTION_ROW),
      components: z
        .array(
          z.object({
            type: z.literal(DISCORD_COMPONENT_TYPE.BUTTON),
            custom_id: z.string().max(100),
          }),
        )
        .min(1)
        .max(2),
    }),
  ]),
});

export async function verifyTeamPreview(
  message: unknown,
  ctx: TeamContext,
  choice: Choice,
  secret: string,
) {
  const parsed = source.safeParse(message);
  if (!parsed.success) return null;
  const m = parsed.data;
  if (
    m.author.id !== ctx.application ||
    m.channel_id !== ctx.channel ||
    (m.application_id != null && m.application_id !== ctx.application) ||
    (m.guild_id !== undefined && m.guild_id !== ctx.guild) ||
    (m.interaction_metadata && m.interaction_metadata.user.id !== ctx.owner) ||
    !(m.flags & EPHEMERAL_FLAG) ||
    (choice.messageId && m.id !== choice.messageId)
  )
    return null;
  const modes: Mode[] = choice.challenge === "-" ? ["t"] : ["y", "n"];
  const renderedButtons = m.components[0].components;
  if (
    renderedButtons.length !== modes.length ||
    renderedButtons.some((b, i) => b.custom_id !== buttonId({ ...choice, mode: modes[i]! }))
  )
    return null;
  const { fields, footer } = m.embeds[0];
  const team = postTeamSchema.safeParse({
    name: unescapeDisplay(fields[0]!.value),
    members: fields.slice(1).map((f) => unescapeDisplay(f.value)),
  });
  if (!team.success || JSON.stringify(fields) !== JSON.stringify(fieldsFor(team.data))) return null;
  const hex = footer.text.slice("確認ID: ".length);
  const signature = Uint8Array.from(hex.match(/../g)!, (pair) => Number.parseInt(pair, 16));
  if (
    !(await crypto.subtle.verify(
      "HMAC",
      await hmac(secret),
      signature,
      proofBytes(ctx, team.data, choice),
    ))
  )
    return null;
  return { team: team.data, messageId: m.id };
}
