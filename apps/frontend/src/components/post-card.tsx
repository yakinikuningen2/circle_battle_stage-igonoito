import { httpUrlSchema, type PostResponse } from "@logeek/shared";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardFooter, CardHeader } from "@/components/ui/card";

export function PostCard({ post }: { post: PostResponse }) {
  const safeUrl = httpUrlSchema.safeParse(post.url);
  const date = new Intl.DateTimeFormat("ja-JP", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: "Asia/Tokyo",
  }).format(new Date(post.createdAt));

  return (
    <article aria-labelledby={`post-${post.id}`}>
      <Card className="post-card">
        <CardHeader className="post-card-header">
          <div className="post-meta">
            <Badge variant={post.status === "published" ? "default" : "secondary"}>
              <span className="status-dot" aria-hidden="true" />
              {post.status === "published" ? "公開中" : "WIP"}
            </Badge>
            <span className="post-kind">
              <Icon name="code" />
              PROJECT
            </span>
          </div>
          <h3 id={`post-${post.id}`} className="post-title">
            {safeUrl.success ? (
              <a href={safeUrl.data} target="_blank" rel="noopener noreferrer">
                {post.title}
                <Icon name="external" />
                <span className="sr-only">（外部サイト・新しいタブで開く）</span>
              </a>
            ) : (
              post.title
            )}
          </h3>
        </CardHeader>
        <CardContent className="post-card-content">
          <p>{post.comment || "この作品の紹介文はまだありません。"}</p>
        </CardContent>
        <CardFooter className="post-card-footer">
          <ul className="tag-list" aria-label="使用技術">
            {post.tags.map((tag, index) => (
              <li key={`${tag}-${index}`}>
                <Badge variant="outline">{tag}</Badge>
              </li>
            ))}
          </ul>
          <div className="post-date">
            <span>Added to the gallery</span>
            <time dateTime={post.createdAt}>{date}</time>
          </div>
        </CardFooter>
      </Card>
    </article>
  );
}
