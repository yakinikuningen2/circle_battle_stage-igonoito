import { GACHA_FORMATS, GACHA_RULE_GROUPS, GACHA_RULES, GACHA_THEMES } from "@logeek/shared";
import styles from "./log-gacha.module.css";

function Candidates({ items }: { items: readonly string[] }) {
  return (
    <ul className={styles.candidates} role="list">
      {items.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ul>
  );
}

export function LogGachaCatalog() {
  return (
    <details className={styles.catalog}>
      <summary>お題の候補を見る</summary>
      <div className={styles.catalogBody}>
        <p>各カテゴリから1つずつ抽選します。候補を見るだけなら抽選されません。</p>
        <section>
          <h3>
            テーマ <span>{GACHA_THEMES.length}件</span>
          </h3>
          <Candidates items={GACHA_THEMES} />
        </section>
        <section>
          <h3>
            制作形式 <span>{GACHA_FORMATS.length}件</span>
          </h3>
          <Candidates items={GACHA_FORMATS} />
        </section>
        <section>
          <h3>
            追加条件 <span>{GACHA_RULES.length}件</span>
          </h3>
          {GACHA_RULE_GROUPS.map(({ label, items }) => (
            <div key={label} className={styles.catalogSubgroup}>
              <h4>{label}</h4>
              <Candidates items={items} />
            </div>
          ))}
        </section>
      </div>
    </details>
  );
}
