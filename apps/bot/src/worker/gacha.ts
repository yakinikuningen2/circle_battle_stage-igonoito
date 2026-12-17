import {
  GACHA_THEMES,
  GACHA_FORMATS,
  GACHA_RULE_GROUPS,
  isCurrentGachaItem,
  categories,
  categoryKeys,
  timerMinutes,
  gachaActionSchema,
  gachaStateSchema,
  type Challenger,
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
type View = "main" | "history" | "confirm" | "catalog";
type Control = { view: View; mask: number; target?: string; action?: GachaAction };

const fixedKeys = (mask: number) => categoryKeys.filter((_, i) => mask & (1 << i));
const describePrompt = (p: Prompt) => [p.theme, p.format, p.rule].join(" × ");

// The panel carries only the draw/challenge ID and three lock bits. Identity comes from Discord.
export function parseGachaControl(customId: string, discordId: string): Control | null {
  const match =
    /^gacha:([1-9][0-9]{16,19}):(main|history|confirm|catalog|retire|draw|easy|chaos|start):(new|[a-f0-9-]{36}):([0-6]):(0|60|90|120)$/.exec(
      customId,
    );
  if (!match || match[1] !== discordId) return null;
  const [, , op, target, bits, duration] = match;
  const mask = Number(bits);
  if ((op !== "start" && duration !== "0") || (target === "new" && mask)) return null;
  if (op === "main" || op === "history" || op === "confirm" || op === "catalog")
    return { view: op, mask, target };
  const candidate =
    op === "draw" || op === "easy" || op === "chaos"
      ? {
          type: "draw",
          previous: target === "new" ? null : target,
          level: op === "chaos" ? "chaos" : "easy",
          locked: fixedKeys(mask),
        }
      : op === "start"
        ? { type: "start", id: target, minutes: Number(duration) || null }
        : { type: "retire", id: target };
  const parsed = gachaActionSchema.safeParse(candidate);
  if (!parsed.success) return null;
  return { view: "main", mask: parsed.data.type === "draw" ? mask : 0, action: parsed.data };
}

function gachaCatalogPanel(discordId: string, control: Control): DiscordWebhookEditPayload {
  return {
    content: [
      "🎲 **お題一覧**",
      "**テーマ**",
      GACHA_THEMES.join("、"),
      "**制作形式**",
      GACHA_FORMATS.join("、"),
      "**追加条件**",
      ...GACHA_RULE_GROUPS.flatMap(({ label, items }) => ["・**" + label + "**", items.join("、")]),
    ].join("\n"),
    embeds: [],
    components: [
      {
        type: component.ACTION_ROW,
        components: [
          {
            type: component.BUTTON,
            style: style.SECONDARY,
            label: "ガチャに戻る",
            custom_id:
              "gacha:" +
              discordId +
              ":main:" +
              (control.target ?? "new") +
              ":" +
              control.mask +
              ":0",
          },
        ],
      },
    ],
  };
}

export function gachaPanel(
  state: GachaState,
  discordId: string,
  control: Control = { view: "main", mask: 0 },
): DiscordWebhookEditPayload {
  const { active, history, completedPostId } = state;
  const draw = history[0];
  const completed = Boolean(completedPostId || draw?.consumed);
  const target = active?.id ?? draw?.id ?? "new";
  const stale = control.target !== undefined && target !== control.target;
  const mask =
    !draw || stale || active || completed
      ? 0
      : categoryKeys.reduce(
          (available, key, i) =>
            isCurrentGachaItem(key, draw[key]) ? available | (control.mask & (1 << i)) : available,
          0,
        );
  const view = stale ? "main" : control.view;
  if (view === "catalog") return gachaCatalogPanel(discordId, { view, target, mask });
  const button = (
    label: string,
    op: string,
    kind: number = style.SECONDARY,
    bits = mask,
    minutes = 0,
    disabled = false,
  ) => ({
    type: component.BUTTON,
    style: kind,
    label,
    custom_id: `gacha:${discordId}:${op}:${target}:${bits}:${minutes}`,
    disabled,
  });
  const row = (...buttons: ReturnType<typeof button>[]) => ({
    type: component.ACTION_ROW,
    components: buttons,
  });
  const components = [];
  const lines: string[] = [];
  if (stale) lines.push("状態が変わったため、最新のお題を表示しました。");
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
    const ready = draw && !completed;
    if (completed) lines.push("🎉 挑戦クリア！ 新しいお題を引けます。");
    if (ready) {
      lines.push(
        "未確定",
        "挑戦すると表示名・アバター・お題・開始日時がギャラリーに掲載されます。\n固定したいカテゴリを最大2つ選んで引き直せます。",
      );
      components.push(
        row(
          ...categoryKeys.map((key, i) => {
            const bit = 1 << i;
            const fixed = Boolean(mask & bit);
            return button(
              (fixed ? "🔒 " : "") + categories[key] + (fixed ? "を解除" : "を固定"),
              "main",
              fixed ? style.PRIMARY : style.SECONDARY,
              mask ^ bit,
              0,
              !isCurrentGachaItem(key, draw[key]) || (!fixed && fixedKeys(mask).length === 2),
            );
          }),
        ),
      );
    } else
      lines.push("挑戦中のお題はありません。お題を引こう。挑戦するまでは何度でも引き直せます。");
    components.push(row(button(ready ? "引き直す" : "お題を引く", "draw", style.PRIMARY)));
    if (ready) {
      lines.push("「挑戦する」はタイマーなし。時間を計るときは分数を選んでください。");
      components.push(
        row(
          button("挑戦する", "start", style.SUCCESS),
          ...timerMinutes.map((n) => button(n + "分で挑戦", "start", style.SUCCESS, 0, n)),
        ),
      );
    }
  }
  if (view !== "confirm") {
    const catalog = button("お題一覧", "catalog");
    if (history.length && view === "history") {
      lines.push("**直近の抽選履歴**", ...history.map((p, i) => i + 1 + ". " + describePrompt(p)));
      components.push(row(button("履歴を閉じる", "main"), catalog));
    } else if (history.length) {
      components.push(row(button("抽選履歴", "history"), catalog));
    } else {
      components.push(row(catalog));
    }
  }
  const prompt = active ?? (completed ? undefined : draw);
  const embeds = prompt
    ? [
        {
          title: active ? "🔒 挑戦中のお題" : "🎲 お題ガチャ",
          color: active ? 0x228866 : 0x5865f2,
          fields: categoryKeys.map((k) => ({
            name: categories[k],
            value: prompt[k],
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
  mutation?: { action: GachaAction; interactionId: string; challenger?: Challenger },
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
  challenger?: Challenger,
): Promise<DiscordWebhookEditPayload> {
  const control: Control | null =
    input === GACHA_COMMAND_NAME
      ? { view: "main", mask: 0, action: { type: "roll", level: "easy" } }
      : input === CHALLENGE_COMMAND_NAME
        ? { view: "main", mask: 0 }
        : parseGachaControl(input, discordId);
  if (!control)
    return {
      content: "無効な操作です。もう一度 `/challenge` を実行してください。",
      components: [],
      embeds: [],
    };
  if (control.view === "catalog") return gachaCatalogPanel(discordId, control);
  try {
    let res = await request(
      binding,
      secret,
      discordId,
      10000,
      control.action
        ? {
            action: control.action,
            interactionId,
            ...(control.action.type === "start" ? { challenger } : {}),
          }
        : undefined,
    );
    const conflict = res.status === 409;
    if (conflict) res = await request(binding, secret, discordId, 10000);
    if (!res.ok) throw new Error("Gacha request failed");
    const state = gachaStateSchema.parse(await res.json());
    const panel = gachaPanel(state, discordId, conflict ? undefined : control);
    if (conflict)
      panel.content =
        (state.active
          ? "挑戦中は新しいお題を引けません。"
          : "操作が重複したか状態が変わったため、最新の状態を表示しました。") +
        "\n" +
        panel.content;
    return panel;
  } catch {
    return {
      content: "状態を確認できませんでした。`/challenge` で最新の状態を確認してください。",
      components: [],
      embeds: [],
    };
  }
}
