import {
  categories,
  categoryKeys,
  levels,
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
type View = "main" | "history" | "confirm";
type Control = { view: View; mask: number; target?: string; action?: GachaAction };

const fixedKeys = (mask: number) => categoryKeys.filter((_, i) => mask & (1 << i));
const describePrompt = (p: Prompt) => [p.theme, p.format, p.rule].join(" × ");

// The panel carries only the draw/challenge ID and three lock bits. Identity comes from Discord.
export function parseGachaControl(customId: string, discordId: string): Control | null {
  const match =
    /^gacha:([1-9][0-9]{16,19}):(main|history|confirm|retire|easy|chaos|start):(new|[a-f0-9-]{36}):([0-6]):(0|60|90|120)$/.exec(
      customId,
    );
  if (!match || match[1] !== discordId) return null;
  const [, , op, target, bits, duration] = match;
  const mask = Number(bits);
  if ((op !== "start" && duration !== "0") || (target === "new" && mask)) return null;
  if (op === "main" || op === "history" || op === "confirm") return { view: op, mask, target };
  const candidate =
    op === "easy" || op === "chaos"
      ? {
          type: "draw",
          previous: target === "new" ? null : target,
          level: op,
          locked: fixedKeys(mask),
        }
      : op === "start"
        ? { type: "start", id: target, minutes: Number(duration) || null }
        : { type: "retire", id: target };
  const parsed = gachaActionSchema.safeParse(candidate);
  if (!parsed.success) return null;
  return { view: "main", mask: parsed.data.type === "draw" ? mask : 0, action: parsed.data };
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
  const mask = stale || active || completed ? 0 : control.mask;
  const view = stale ? "main" : control.view;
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
    lines.push("🔒 **挑戦中** · " + levels[active.level]);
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
        "未確定 · " + levels[draw.level],
        "挑戦すると表示名・アバター・お題・開始日時がギャラリーに掲載されます。\n固定したいカテゴリを最大2つ選び、難易度を選んで引き直せます。",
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
              !fixed && fixedKeys(mask).length === 2,
            );
          }),
        ),
      );
    } else
      lines.push(
        "挑戦中のお題はありません。難易度を選んでお題を引こう。挑戦するまでは何度でも引き直せます。",
      );
    const verb = ready ? "で引き直す" : "で引く";
    const ruleLocked = Boolean(ready && fixedKeys(mask).includes("rule"));
    components.push(
      row(
        button(
          "ゆるめ" + verb,
          "easy",
          style.PRIMARY,
          mask,
          0,
          ruleLocked && draw.level !== "easy",
        ),
        button(
          "カオス" + verb,
          "chaos",
          style.PRIMARY,
          mask,
          0,
          ruleLocked && draw.level !== "chaos",
        ),
      ),
    );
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
  if (history.length && view !== "confirm") {
    if (view === "history") {
      lines.push(
        "**直近の抽選履歴**",
        ...history.map((p, i) => `${i + 1}. ${describePrompt(p)}（${levels[p.level]}）`),
      );
      components.push(row(button("履歴を閉じる", "main")));
    } else components.push(row(button("抽選履歴", "history")));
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
