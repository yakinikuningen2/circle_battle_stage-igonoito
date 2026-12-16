import {
  categories,
  categoryKeys,
  gachaActionSchema,
  gachaStateSchema,
  type GachaAction,
  type GachaState,
  type Prompt,
} from "@logeek/shared";
import { BUTTON_STYLE as style, DISCORD_COMPONENT_TYPE as component } from "./discord-types";
import type { DiscordWebhookEditPayload } from "./discord-rest";
import type { ServiceBindingFetcher } from "./interaction-handler";

export const GACHA_COMMAND_NAME = "gacha";
export const CHALLENGE_COMMAND_NAME = "challenge";
export const GACHA_PREFIX = "gacha:";
type View = "main" | "history" | "confirm";
type RetireAction = Extract<GachaAction, { type: "retire" }>;
type Control = { view: View; target?: string; action?: RetireAction };

const describePrompt = (p: Prompt) => [p.theme, p.format, p.rule].join(" × ");

// This is a public navigation hint, never proof of identity. LOG authenticates on its own.
export function webGachaLink(gachaUrl?: string): DiscordWebhookEditPayload {
  if (!gachaUrl)
    return {
      content: "現在、LOGのお題ガチャを開けません。時間をおいてお試しください。",
      components: [],
      embeds: [],
    };
  return {
    content: "LOGでお題を引き、気に入ったら「決定」を押してください。",
    components: [
      {
        type: component.ACTION_ROW,
        components: [
          { type: component.BUTTON, style: style.LINK, label: "お題ガチャを引く", url: gachaUrl },
        ],
      },
    ],
    embeds: [],
  };
}

// Old Discord panels may still be visible. Only status/history and retirement remain actionable.
export function parseGachaControl(customId: string, discordId: string): Control | null {
  const match =
    /^gacha:([1-9][0-9]{16,19}):(main|history|confirm|retire):([a-f0-9-]{36}):[0-6]:0$/.exec(
      customId,
    );
  if (!match || match[1] !== discordId) return null;
  const [, , op, target] = match;
  if (op === "main" || op === "history" || op === "confirm") return { view: op, target };
  const parsed = gachaActionSchema.safeParse({ type: "retire", id: target });
  if (!parsed.success || parsed.data.type !== "retire") return null;
  return { view: "main", action: parsed.data };
}

export function gachaPanel(
  state: GachaState,
  discordId: string,
  control: Control = { view: "main" },
  gachaUrl?: string,
): DiscordWebhookEditPayload {
  const { active, history, completedPostId } = state;
  const draw = history[0];
  const completed = Boolean(completedPostId || draw?.consumed);
  const target = active?.id ?? draw?.id ?? "new";
  const stale = control.target !== undefined && target !== control.target;
  const view = stale ? "main" : control.view;
  const button = (label: string, op: View | "retire", kind: number = style.SECONDARY) => ({
    type: component.BUTTON,
    style: kind,
    label,
    custom_id: GACHA_PREFIX + [discordId, op, target, 0, 0].join(":"),
  });
  const row = (...buttons: ReturnType<typeof button>[]) => ({
    type: component.ACTION_ROW,
    components: buttons,
  });
  const components: Record<string, unknown>[] = [];
  const lines: string[] = [];
  if (stale) lines.push("状態が変わったため、最新の状態を表示しました。");
  if (active) {
    lines.push("🔒 **挑戦中**");
    if (active.endsAt)
      lines.push(
        `タイマー終了 <t:${Math.floor(Date.parse(active.endsAt) / 1000)}:R>（時間が過ぎても続けられます）`,
      );
    if (view === "confirm") {
      lines.push("リタイアしますか？ ペナルティはありません。");
      components.push(
        row(button("リタイアする", "retire", style.DANGER), button("挑戦を続ける", "main")),
      );
    } else {
      lines.push(
        "`/register challenge:True` でこのお題と作品を紐付けると解放されます。公開済み（published）の作品を登録してください。",
      );
      components.push(row(button("リタイア", "confirm", style.DANGER)));
    }
  } else {
    lines.push(completed ? "🎉 挑戦クリア！" : "挑戦中のお題はありません。");
    const link = webGachaLink(gachaUrl);
    lines.push(link.content);
    components.push(...(link.components ?? []));
  }
  if (history.length && view !== "confirm") {
    if (view === "history") {
      lines.push("**直近の抽選履歴**", ...history.map((p, i) => `${i + 1}. ${describePrompt(p)}`));
      components.push(row(button("履歴を閉じる", "main")));
    } else components.push(row(button("抽選履歴", "history")));
  }
  const embeds = active
    ? [
        {
          title: "🔒 挑戦中のお題",
          color: 0x228866,
          fields: categoryKeys.map((k) => ({
            name: categories[k],
            value: active[k],
            inline: true,
          })),
        },
      ]
    : [];
  return { content: lines.join("\n"), components, embeds };
}

function request(
  binding: ServiceBindingFetcher,
  secret: string,
  discordId: string,
  timeoutMs: number,
  mutation?: { action: RetireAction; interactionId: string },
) {
  return binding.fetch("https://backend.internal/api/internal/activity/gacha", {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/json", "X-Internal-Secret": secret },
    body: JSON.stringify({ discordId, ...mutation }),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

export async function activeChallenge(
  binding: ServiceBindingFetcher,
  secret: string,
  discordId: string,
  timeoutMs: number,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request(binding, secret, discordId, timeoutMs).then(async (response) => {
        if (!response.ok) throw new Error("Challenge unavailable");
        return gachaStateSchema.parse(await response.json()).active;
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Modal deadline")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function processGacha(
  binding: ServiceBindingFetcher,
  secret: string,
  discordId: string,
  interactionId: string,
  input: string,
  gachaUrl?: string,
): Promise<DiscordWebhookEditPayload> {
  const control: Control | null =
    input === CHALLENGE_COMMAND_NAME ? { view: "main" } : parseGachaControl(input, discordId);
  if (!control) return webGachaLink(gachaUrl);
  try {
    let res = await request(
      binding,
      secret,
      discordId,
      10000,
      control.action ? { action: control.action, interactionId } : undefined,
    );
    const conflict = res.status === 409;
    if (conflict) res = await request(binding, secret, discordId, 10000);
    if (!res.ok) throw new Error("Gacha request failed");
    const state = gachaStateSchema.parse(await res.json());
    const panel = gachaPanel(state, discordId, conflict ? undefined : control, gachaUrl);
    if (conflict)
      panel.content =
        "操作が重複したか状態が変わったため、最新の状態を表示しました。\n" + panel.content;
    return panel;
  } catch {
    return {
      content: "状態を確認できませんでした。`/challenge` で最新の状態を確認してください。",
      components: [],
      embeds: [],
    };
  }
}
