import type { PostResponse } from "@logeek/shared";

export function HomeIntro({ posts }: { posts?: PostResponse[] }) {
  const tagCount = posts ? new Set(posts.flatMap((post) => post.tags)).size : undefined;

  return (
    <>
      <section className="home-intro" aria-labelledby="home-title">
        <p className="home-eyebrow">LoGeek Gallery</p>
        <h1 id="home-title">つくったものを、みんなに。</h1>
        <p className="home-description">
          LoGeekは、サークルメンバーがものづくりを楽しむコミュニティです。
          このギャラリーでは、メンバーの作品と使われた技術を紹介しています。
        </p>
        <div className="home-actions">
          <a className="home-action primary" href="#works">
            作品を見る
          </a>
          <a className="home-action" href="#register-guide">
            作品の登録方法
          </a>
        </div>
        {posts && (
          <dl className="home-stats" aria-label="ギャラリーの作品と技術タグの数">
            <div>
              <dt>作品</dt>
              <dd>{posts.length}件</dd>
            </div>
            <div>
              <dt>技術タグ</dt>
              <dd>{tagCount}種類</dd>
            </div>
          </dl>
        )}
      </section>
      <section className="register-guide" id="register-guide" aria-labelledby="register-title">
        <h2 id="register-title">作品を登録するには</h2>
        <p>サークルメンバーは、Discordの登録が許可されたチャンネルから作品を登録できます。</p>
        <ol>
          <li>
            登録用チャンネルで <code>/register</code> を実行します。
          </li>
          <li>表示されたフォームにタイトルと作品URLを入力します。一言コメントとタグは任意です。</li>
          <li>公開ステータスを選んで送信します。未選択の場合は「開発中」になります。</li>
        </ol>
        <p>登録後、このページを再読み込みすると作品一覧に表示されます。</p>
      </section>
    </>
  );
}
