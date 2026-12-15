import { httpUrlSchema, type PublicPostAuthor } from "@logeek/shared";

interface AuthorBylineProps {
  author: PublicPostAuthor;
  accent?: "cyan" | "coral";
  compact?: boolean;
  extraLinks?: React.ReactNode;
}

export function GitHubIcon({ size = 15 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
      <path d="M12 .7a11.6 11.6 0 0 0-3.67 22.6c.58.1.79-.25.79-.56v-2.16c-3.23.7-3.9-1.38-3.9-1.38-.52-1.35-1.28-1.7-1.28-1.7-1.06-.73.08-.71.08-.71 1.17.08 1.79 1.2 1.79 1.2 1.03 1.78 2.72 1.27 3.38.97.1-.75.41-1.26.74-1.56-2.58-.29-5.29-1.28-5.29-5.74 0-1.27.45-2.31 1.19-3.12-.12-.3-.51-1.48.12-3.08 0 0 .97-.31 3.19 1.19a11 11 0 0 1 5.82 0c2.21-1.5 3.18-1.19 3.18-1.19.64 1.6.24 2.78.12 3.08.75.81 1.2 1.85 1.2 3.12 0 4.47-2.73 5.44-5.31 5.73.42.36.78 1.07.78 2.16v3.2c0 .31.21.67.8.56A11.6 11.6 0 0 0 12 .7Z" />
    </svg>
  );
}

export function XIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
      <path
        fillRule="evenodd"
        d="M2 2h6.6l4.96 6.63L19.34 2h2.55l-7.15 8.17L22.9 22h-6.65l-5.52-7.7L4 22H1.4l8.12-9.27Zm3.2 1.7 12 16.6h2.44L7.75 3.7Z"
      />
    </svg>
  );
}

export function AuthorByline({
  author,
  accent = "cyan",
  compact = true,
  extraLinks,
}: AuthorBylineProps) {
  const initial = ([...author.displayName.replace(/^@/, "")][0] || "•").toUpperCase();
  const safeGitHub = author.githubUrl ? httpUrlSchema.safeParse(author.githubUrl) : null;
  const safeX = author.xUrl ? httpUrlSchema.safeParse(author.xUrl) : null;
  const tone = accent === "coral" ? "#ff724d" : "#38bdf8";

  return (
    <div className="byline">
      <span className="credit">
        <span className="avatar" aria-hidden="true" style={{ ["--tone" as string]: tone }}>
          {initial}
        </span>
        <span className="credit-name font-mono">{author.displayName}</span>
      </span>
      {(safeGitHub?.success || safeX?.success || extraLinks) && (
        <span className="author-links">
          {safeGitHub?.success && (
            <a
              className="author-link"
              href={safeGitHub.data}
              target="_blank"
              rel="noopener noreferrer"
              title="GitHub"
              aria-label={`${author.displayName} の GitHub（新しいタブで開く）`}
            >
              <GitHubIcon size={compact ? 15 : 16} />
              {!compact && <span>GitHub</span>}
            </a>
          )}
          {safeX?.success && (
            <a
              className="author-link"
              href={safeX.data}
              target="_blank"
              rel="noopener noreferrer"
              title="X"
              aria-label={`${author.displayName} の X（新しいタブで開く）`}
            >
              <XIcon size={compact ? 14 : 15} />
              {!compact && <span>X</span>}
            </a>
          )}
          {extraLinks}
        </span>
      )}
    </div>
  );
}
