import { GACHA_FORMATS, GACHA_RULE_GROUPS, GACHA_RULES, GACHA_THEMES } from "@logeek/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LogGacha } from "./log-gacha";
import { LogGachaCatalog } from "./log-gacha-catalog";

describe("LogGachaCatalog", () => {
  it("renders all shared candidates exactly once, grouped in draw order", () => {
    const html = renderToStaticMarkup(<LogGachaCatalog />);
    expect(html).toMatch(/^<details[^>]*><summary>お題の候補を見る<\/summary>/);
    expect(html).not.toMatch(/<details[^>]*\sopen(?:\s|=|>)/);
    expect([...html.matchAll(/<li>([^<]+)<\/li>/g)].map((match) => match[1])).toEqual([
      ...GACHA_THEMES,
      ...GACHA_FORMATS,
      ...GACHA_RULES,
    ]);
    const groups = [...html.matchAll(/<h4>([^<]+)<\/h4>/g)].map((match) => match[1]);
    expect(groups).toEqual(GACHA_RULE_GROUPS.map(({ label }) => label));
    for (const { label, items } of GACHA_RULE_GROUPS) {
      const groupHtml = html.slice(
        html.indexOf("<h4>" + label),
        html.indexOf("</ul>", html.indexOf("<h4>" + label)),
      );
      expect([...groupHtml.matchAll(/<li>([^<]+)<\/li>/g)].map((match) => match[1])).toEqual(items);
    }
  });

  it("includes the disclosure in the initial dialog without drawing or awaiting login status", () => {
    const html = renderToStaticMarkup(<LogGacha onStarted={() => {}} onAuthRejected={() => {}} />);
    expect(html).toMatch(/<dialog[^>]*>[\s\S]*<details[^>]*><summary>お題の候補を見る/);
    expect(html.indexOf("お題の候補を見る")).toBeLessThan(html.indexOf("ログイン状況を確認中"));
    expect(html).not.toContain("今回のお題");
  });
});
