import { useId } from "react";

interface FallbackArtworkProps {
  seed: string;
  accent?: "cyan" | "coral";
}

function hashSeed(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function FallbackArtwork({ seed, accent = "cyan" }: FallbackArtworkProps) {
  const rawId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const h = hashSeed(seed);
  const variant = h % 4;
  const primary = accent === "coral" ? "#ff5e3a" : "#38bdf8";
  const secondary = accent === "coral" ? "#38bdf8" : "#6ee7b7";
  const skyLight = accent === "coral" ? "#2d1a3e" : "#153257";
  const skyDark = "#070e1a";
  const gradId = `orb-grad-${rawId}`;
  const barGradId = `orb-bar-${rawId}`;

  const stars = Array.from({ length: 24 }, (_, idx) => {
    const cx = ((h + idx * 97 + idx * idx * 13) % 760) + 20;
    const cy = ((h * 3 + idx * 61 + idx * idx * 7) % 410) + 20;
    const r = idx % 5 === 0 ? 2 : 1.2;
    const opacity = 0.2 + ((idx + (h % 5)) % 6) * 0.1;
    return <circle key={idx} cx={cx} cy={cy} r={r} fill="#b8ecff" opacity={opacity} />;
  });

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 800 450"
      preserveAspectRatio="xMidYMid slice"
      className="w-full h-full block"
      aria-hidden="true"
    >
      <defs>
        <radialGradient id={gradId} cx="55%" cy="45%" r="70%">
          <stop offset="0%" stopColor={skyLight} />
          <stop offset="100%" stopColor={skyDark} />
        </radialGradient>
        <linearGradient id={barGradId} x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor={secondary} />
          <stop offset="100%" stopColor={primary} />
        </linearGradient>
      </defs>

      <rect width="800" height="450" fill={`url(#${gradId})`} />
      {stars}

      <g fill="none" stroke="#93c5fd" opacity="0.28" transform="rotate(-18 400 225)">
        <ellipse cx="400" cy="225" rx="330" ry="125" strokeDasharray="4 9" strokeWidth="1.5" />
        <ellipse cx="400" cy="225" rx="250" ry="190" strokeWidth="1.2" opacity="0.55" />
      </g>

      {variant === 0 && (
        <g>
          <circle
            cx="400"
            cy="225"
            r="110"
            fill="none"
            stroke={primary}
            strokeWidth="6"
            strokeDasharray="18 14"
            opacity="0.85"
          />
          <circle cx="400" cy="225" r="56" fill="#0e192d" stroke={secondary} strokeWidth="2.5" />
          <circle cx="400" cy="225" r="20" fill={primary} />
          <circle cx="512" cy="142" r="9" fill={secondary} />
          <circle cx="290" cy="296" r="7" fill={primary} />
        </g>
      )}

      {variant === 1 && (
        <g>
          {Array.from({ length: 18 }, (_, i) => {
            const barH = Math.max(
              16,
              44 + ((h >> (i % 12)) % 140) + Math.round(40 * Math.sin(i * 0.6)),
            );
            return (
              <rect
                key={i}
                x={145 + i * 28}
                y={330 - barH}
                width="16"
                height={barH}
                rx="4"
                fill={`url(#${barGradId})`}
                opacity="0.85"
              />
            );
          })}
          <path d="M130 338 H670" stroke="#38bdf8" strokeWidth="2" opacity="0.5" />
        </g>
      )}

      {variant === 2 && (
        <g fill="none" strokeLinecap="round">
          <path
            d="M110 265 Q 200 120, 295 235 T 480 215 T 690 190"
            stroke={primary}
            strokeWidth="5"
          />
          <path
            d="M110 295 Q 220 180, 320 265 T 515 245 T 690 230"
            stroke={secondary}
            strokeWidth="2.5"
            opacity="0.7"
          />
          {[
            [205, 188],
            [390, 224],
            [565, 200],
          ].map(([cx, cy], idx) => (
            <circle
              key={idx}
              cx={cx}
              cy={cy}
              r="10"
              fill="#070e1a"
              stroke={secondary}
              strokeWidth="4"
            />
          ))}
        </g>
      )}

      {variant === 3 && (
        <g>
          <rect
            x="160"
            y="88"
            width="480"
            height="274"
            rx="16"
            fill="#0e192d"
            stroke="#244364"
            strokeWidth="2"
          />
          <circle cx="192" cy="118" r="6" fill="#ff5e3a" />
          <circle cx="214" cy="118" r="6" fill="#fcd34d" />
          <circle cx="236" cy="118" r="6" fill="#6ee7b7" />
          <path d="M160 140 H640" stroke="#1e3354" strokeWidth="1.5" />
          {[0, 1, 2, 3, 4].map((row) => (
            <rect
              key={row}
              x={195 + (row % 2) * 28}
              y={172 + row * 32}
              width={180 + ((h + row * 73) % 190)}
              height="12"
              rx="6"
              fill={row % 2 === 0 ? primary : secondary}
              opacity={0.78 - row * 0.08}
            />
          ))}
        </g>
      )}
    </svg>
  );
}
