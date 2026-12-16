import { useId } from "react";
import styles from "./log-gacha.module.css";

type DrawPhase = "idle" | "drawing" | "capsule" | "opening" | "revealed";

const chamberCapsules = [
  [107, 111, "#b7bffd", "#5265be", -22],
  [141, 107, "#c0b9f9", "#6760bf", 12],
  [179, 116, "#9fb2f6", "#515eb9", -16],
  [216, 108, "#c4c7fb", "#615db6", 24],
  [96, 149, "#a6baf4", "#5163b6", -20],
  [128, 158, "#c7c8ff", "#6566c1", 17],
  [164, 152, "#a1acec", "#5361b0", -16],
  [199, 155, "#c5c0fb", "#6762b2", 25],
  [225, 140, "#aab5fc", "#5264bd", -27],
] as const;

export function LogGachaMachine({ phase }: { phase: DrawPhase }) {
  const glass = useId();
  const edge = useId();
  const platform = useId();
  const control = useId();
  return (
    <div
      className={styles.machine}
      data-phase={phase}
      data-machine="glass-chamber"
      aria-hidden="true"
    >
      <svg viewBox="42 12 236 306" focusable="false" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <radialGradient id={glass} cx=".45" cy=".34" r=".76">
            <stop offset="0" stopColor="#8b94ff" stopOpacity=".22" />
            <stop offset=".69" stopColor="#5866dc" stopOpacity=".13" />
            <stop offset="1" stopColor="#9aa3ff" stopOpacity=".31" />
          </radialGradient>
          <linearGradient id={edge} x1="0" x2="1" y1="0" y2="1">
            <stop offset="0" stopColor="#c6caff" stopOpacity=".81" />
            <stop offset=".58" stopColor="#7783e2" stopOpacity=".36" />
            <stop offset="1" stopColor="#8c98ff" stopOpacity=".72" />
          </linearGradient>
          <linearGradient id={platform} x2="0" y2="1">
            <stop offset="0" stopColor="#3c4058" />
            <stop offset="1" stopColor="#252838" />
          </linearGradient>
          <linearGradient id={control} x2="0" y2="1">
            <stop offset="0" stopColor="#abb5d5" />
            <stop offset="1" stopColor="#707fa8" />
          </linearGradient>
        </defs>
        <g>
          <rect
            x="66"
            y="26"
            width="188"
            height="164"
            rx="34"
            fill={`url(#${glass})`}
            stroke={`url(#${edge})`}
            strokeWidth="1.8"
          />
          <rect
            x="75"
            y="35"
            width="170"
            height="145"
            rx="25"
            fill="none"
            stroke="#a6b0ff"
            strokeOpacity=".21"
          />
          <path
            d="M83 81V64q0-16 19-20h18m105 2q10 4 12 14"
            fill="none"
            stroke="#e0e4ff"
            strokeOpacity=".38"
            strokeWidth="2.5"
            strokeLinecap="round"
          />
          <g className={styles.balls}>
            {chamberCapsules.map(([x, y, top, bottom, tilt]) => (
              <g key={x} transform={`translate(${x} ${y}) rotate(${tilt})`}>
                <circle r="17" fill={top} stroke="#444f92" strokeWidth="1.4" />
                <path d="M-17 0h34a17 17 0 0 1-34 0Z" fill={bottom} />
                <path
                  d="M-9-7q3-5 9-5"
                  fill="none"
                  stroke="#f1f1ff"
                  strokeOpacity=".62"
                  strokeWidth="2"
                  strokeLinecap="round"
                />
              </g>
            ))}
          </g>
        </g>
        <g data-part="flared-base">
          <ellipse cx="160" cy="307" rx="109" ry="7" fill="#11121a" opacity=".88" />
          <path
            d="M78 178h164a10 10 0 0 1 10 9l15 101a13 13 0 0 1-13 17H66a13 13 0 0 1-13-17l15-101a10 10 0 0 1 10-9Z"
            fill={`url(#${platform})`}
            stroke="#636b91"
            strokeWidth="1.6"
          />
          <path
            d="M70 185h180"
            fill="none"
            stroke="#a1adfa"
            strokeOpacity=".53"
            strokeWidth="1.7"
            strokeLinecap="round"
          />
          <g data-part="control-panel">
            <rect
              x="122"
              y="202"
              width="76"
              height="49"
              rx="12"
              fill={`url(#${control})`}
              stroke="#c9d1eb"
              strokeWidth="1.3"
            />
            <circle cx="160" cy="226" r="15" fill="#444f75" stroke="#d2d8ed" strokeWidth="1.7" />
            <g className={styles.crank}>
              <path d="M160 226h20" stroke="#dce1f8" strokeWidth="8" strokeLinecap="round" />
              <circle cx="160" cy="226" r="6.5" fill="#8090cb" stroke="#dde3f7" strokeWidth="1.5" />
            </g>
          </g>
          <g data-part="capsule-arch">
            <path
              d="M111 301v-16a26 26 0 0 1 26-26h46a26 26 0 0 1 26 26v16Z"
              fill="#151825"
              stroke="#7a86ba"
              strokeWidth="1.6"
            />
            <path d="M119 301v-15a19 19 0 0 1 19-19h44a19 19 0 0 1 19 19v15Z" fill="#0d101a" />
            <path
              d="M114 302h92"
              fill="none"
              stroke="#a5b0e3"
              strokeOpacity=".56"
              strokeWidth="2"
              strokeLinecap="round"
            />
          </g>
        </g>
      </svg>
    </div>
  );
}
