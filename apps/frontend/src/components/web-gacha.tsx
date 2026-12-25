"use client";

import { categories, categoryKeys, drawGachaPrompt, type Prompt } from "@logeek/shared";
import { useEffect, useId, useRef, useState } from "react";
import styles from "./web-gacha.module.css";

const PHASE_DURATION_MS = { drawing: 1250, capsule: 260, opening: 900 } as const;
const balls = [
  [86, 126, "#f1bdc7"],
  [117, 107, "#ffcf8a"],
  [153, 114, "#c8b6ed"],
  [191, 105, "#bfe3cb"],
  [225, 126, "#aeddfe"],
  [93, 156, "#ffe5ac"],
  [126, 155, "#b9d8fb"],
  [162, 148, "#f6beda"],
  [198, 150, "#ffe3a0"],
  [225, 161, "#d1c2fc"],
  [111, 178, "#bce2cf"],
  [145, 178, "#ffd0a4"],
  [179, 178, "#b7d9f6"],
  [211, 181, "#f3c1ce"],
] as const;

export type DrawPhase = "idle" | "drawing" | "capsule" | "opening" | "revealed";

type BusyPhase = keyof typeof PHASE_DURATION_MS;

function isGachaBusy(phase: DrawPhase): phase is BusyPhase {
  return phase === "drawing" || phase === "capsule" || phase === "opening";
}

export function nextGachaPhase(
  phase: DrawPhase,
  action: "draw" | "motion-finished",
  reducedMotion = false,
): DrawPhase {
  if (action === "draw" && !isGachaBusy(phase)) return reducedMotion ? "revealed" : "drawing";
  if (action === "motion-finished") {
    if (phase === "drawing") return "capsule";
    if (phase === "capsule") return "opening";
    if (phase === "opening") return "revealed";
  }
  return phase;
}

function ToyMachine({ phase }: { phase: DrawPhase }) {
  return (
    <div className={styles.machine} data-phase={phase} aria-hidden="true">
      <svg viewBox="0 0 320 326" focusable="false" xmlns="http://www.w3.org/2000/svg">
        <ellipse cx="160" cy="312" rx="112" ry="13" fill="#a64937" opacity=".16" />
        <path d="M82 276h156v30H82z" fill="#842a2c" stroke="#602126" strokeWidth="3" />
        <path
          d="M70 297h180a8 8 0 0 1 8 8v4H62v-4a8 8 0 0 1 8-8Z"
          fill="#d7493e"
          stroke="#602126"
          strokeWidth="3"
        />
        <rect
          x="61"
          y="48"
          width="198"
          height="157"
          rx="36"
          fill="#efd5b5"
          stroke="#602126"
          strokeWidth="4"
        />
        <path
          d="M73 86q0-28 28-28h118q28 0 28 28v88q0 25-25 25H98q-25 0-25-25Z"
          fill="#fcf3db"
          stroke="#a6533d"
          strokeWidth="3"
        />
        <path d="M82 182c21 7 133 12 156-1v12H82Z" fill="#e8b991" opacity=".64" />
        <g className={styles.balls}>
          {balls.map(([cx, cy, fill]) => (
            <g key={`${cx}-${cy}`}>
              <circle cx={cx} cy={cy} r="13" fill={fill} stroke="#825248" strokeWidth="1.8" />
              <path
                d={`M${cx - 11} ${cy + 3}q10 4 22-3`}
                stroke="#825248"
                strokeWidth="1.3"
                fill="none"
                opacity=".65"
              />
              <ellipse
                cx={cx - 4}
                cy={cy - 5}
                rx="5"
                ry="2.2"
                fill="#fff"
                opacity=".62"
                transform={`rotate(-30 ${cx - 4} ${cy - 5})`}
              />
            </g>
          ))}
        </g>
        <path
          d="M85 81q4-12 17-13h20M94 85l-3 31M229 70q10 4 11 18"
          fill="none"
          stroke="#fff"
          strokeWidth="5"
          strokeLinecap="round"
          opacity=".77"
        />
        <path
          d="M72 22q10-13 32-13h112q22 0 32 13l8 26H64Z"
          fill="#d84239"
          stroke="#602126"
          strokeWidth="4"
        />
        <path
          d="M75 30q12-8 28-8h113"
          fill="none"
          stroke="#ff9477"
          strokeWidth="5"
          strokeLinecap="round"
        />
        <path
          d="M64 45h192a9 9 0 0 1 9 9v6H55v-6a9 9 0 0 1 9-9Z"
          fill="#e95c46"
          stroke="#602126"
          strokeWidth="3"
        />
        <path
          d="M61 194h198v89q0 11-11 11H72q-11 0-11-11Z"
          fill="#d5463c"
          stroke="#602126"
          strokeWidth="4"
        />
        <path d="M67 204h186v15H67Z" fill="#ef7456" />
        <path
          d="M74 228v51M245 229v49"
          fill="none"
          stroke="#f07558"
          strokeWidth="4"
          strokeLinecap="round"
        />
        <rect
          x="117"
          y="207"
          width="86"
          height="78"
          rx="10"
          fill="#fff0cc"
          stroke="#602126"
          strokeWidth="4"
        />
        <rect x="132" y="217" width="56" height="7" rx="3.5" fill="#7a3930" />
        <circle cx="160" cy="249" r="18" fill="#e3a777" stroke="#744336" strokeWidth="3" />
        <g className={styles.crank}>
          <circle cx="160" cy="249" r="9" fill="#a95340" />
          <rect
            x="153"
            y="243"
            width="36"
            height="12"
            rx="6"
            fill="#ffeabd"
            stroke="#69372d"
            strokeWidth="3"
          />
          <circle cx="185" cy="249" r="6" fill="#e46a4c" stroke="#69372d" strokeWidth="2" />
        </g>
        <path
          d="M115 299v-18q0-10 11-10h68q11 0 11 10v18Z"
          fill="#542629"
          stroke="#612129"
          strokeWidth="3"
        />
        <path d="M126 278h68q5 0 5 6v8h-78v-8q0-6 5-6Z" fill="#703337" />
        <path d="M119 298h82" stroke="#ffc193" strokeWidth="3" strokeLinecap="round" />
        <Capsule phase={phase} />
      </svg>
    </div>
  );
}

function prefersReducedMotion() {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

const statusText: Record<DrawPhase, string> = {
  idle: "ガチャを回すと、カプセルが開いてお題が出ます。",
  drawing: "カプセルが落ちてきます。",
  capsule: "カプセルが出ました。",
  opening: "カプセルを開けています。",
  revealed: "3つのお題が出ました。",
};

const drawLabel: Record<DrawPhase, string> = {
  idle: "ガチャを回す",
  drawing: "カプセルが落ちてきます…",
  capsule: "まもなく開きます…",
  opening: "開けています…",
  revealed: "もう一度引く",
};

function Capsule({ phase }: { phase: DrawPhase }) {
  return (
    <g className={styles.capsule} data-visible={phase !== "idle" && phase !== "revealed"}>
      <g className={styles.capsuleBottom}>
        <path
          d="M140 286h40a20 20 0 0 1-40 0Z"
          fill="var(--capsule-bottom, #f28f83)"
          stroke="var(--capsule-edge, #65372e)"
          strokeWidth="2.4"
        />
      </g>
      <path
        className={styles.seamFlash}
        d="M135 286h50 M160 265v-5 M185 278l5-3 M135 278l-5-3"
        fill="none"
        stroke="var(--capsule-flash, #fff3ac)"
        strokeWidth="2.6"
        strokeLinecap="round"
      />
      <g className={styles.capsuleTop}>
        <path
          d="M140 286a20 20 0 0 1 40 0Z"
          fill="var(--capsule-top, #ffe5a6)"
          stroke="var(--capsule-edge, #65372e)"
          strokeWidth="2.4"
        />
        <path
          d="M147 280q4-6 10-7"
          fill="none"
          stroke="var(--capsule-reflection, #fff8e9)"
          strokeWidth="3"
          strokeLinecap="round"
        />
      </g>
      <path
        className={styles.seamLine}
        d="M140 286h40"
        fill="none"
        stroke="var(--capsule-flash, #fff8ce)"
        strokeWidth="2.9"
        strokeLinecap="round"
      />
    </g>
  );
}

const activityCapsules = [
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

export function ActivityMachine({ phase, log = false }: { phase: DrawPhase; log?: boolean }) {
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
        <g className={styles.activityChamber}>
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
            {activityCapsules.map(([x, y, top, bottom, tilt]) => (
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
            <g className={styles.activityCrank}>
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
        {log ? null : <Capsule phase={phase} />}
      </svg>
    </div>
  );
}

function GachaContent({ activity = false, hintId }: { activity?: boolean; hintId: string }) {
  const drawPending = useRef(false);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const [phase, setPhase] = useState<DrawPhase>("idle");
  const [prompt, setPrompt] = useState<Prompt>();
  const [copyStatus, setCopyStatus] = useState("");

  useEffect(() => {
    if (isGachaBusy(phase)) {
      const timer = window.setTimeout(
        () => setPhase((current) => nextGachaPhase(current, "motion-finished")),
        PHASE_DURATION_MS[phase],
      );
      return () => window.clearTimeout(timer);
    }
  }, [phase]);

  useEffect(() => {
    if (phase === "revealed") {
      drawPending.current = false;
      resultHeading.current?.focus();
    }
  }, [phase, prompt]);

  const draw = () => {
    if (drawPending.current || isGachaBusy(phase)) return;
    const next = nextGachaPhase(phase, "draw", prefersReducedMotion());
    drawPending.current = isGachaBusy(next);
    setCopyStatus("");
    setPrompt(drawGachaPrompt({ previous: prompt }));
    setPhase(next);
  };

  const copyPrompt = async () => {
    if (phase !== "revealed" || !prompt) return;
    try {
      await navigator.clipboard.writeText(
        categoryKeys.map((key) => categories[key] + "：" + prompt[key]).join("\n"),
      );
      setCopyStatus("お題をコピーしました。");
    } catch {
      setCopyStatus("コピーできませんでした。お題を選択してコピーしてください。");
    }
  };

  const busy = isGachaBusy(phase);
  return (
    <>
      {phase !== "revealed" &&
        (activity ? <ActivityMachine phase={phase} /> : <ToyMachine phase={phase} />)}
      <p className={styles.status} role="status" aria-live="polite">
        {copyStatus || statusText[phase]}
      </p>
      {phase === "revealed" && prompt && (
        <section className={styles.ticket} aria-label="抽選結果">
          <h3 ref={resultHeading} tabIndex={-1}>
            今回のお題
          </h3>
          <dl>
            {categoryKeys.map((key) => (
              <div key={key} className={styles.ticketRow}>
                <dt>{categories[key]}</dt>
                <dd>{prompt[key]}</dd>
              </div>
            ))}
          </dl>
          <button type="button" className={styles.copy} onClick={() => void copyPrompt()}>
            お題をコピー
          </button>
        </section>
      )}
      <button type="button" className={styles.primary} disabled={busy} onClick={draw}>
        {drawLabel[phase]}
      </button>
      <p className={styles.hint} id={hintId}>
        {activity ? (
          <>
            Activityで引いたお題は自分の画面だけに表示され、挑戦には引き継がれません。挑戦する場合はチャンネルで{" "}
            <code>/gacha</code> を実行してください。
          </>
        ) : (
          <>
            Webのお題はDiscordに引き継がれません。挑戦するならDiscordの <code>/gacha</code>{" "}
            から別に引いてください。
          </>
        )}
      </p>
    </>
  );
}

export function WebGacha() {
  const titleId = useId();
  const hintId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [contentKey, setContentKey] = useState(0);

  return (
    <div className={styles.launcher}>
      <button
        type="button"
        ref={trigger}
        className={styles.trigger}
        aria-haspopup="dialog"
        onClick={() => dialog.current?.showModal()}
      >
        <span className={styles.triggerIcon} aria-hidden="true">
          ?
        </span>
        お題ガチャ
      </button>
      <dialog
        ref={dialog}
        className={styles.dialog}
        aria-labelledby={titleId}
        aria-describedby={hintId}
        onClose={() => {
          setContentKey((value) => value + 1);
          trigger.current?.focus();
        }}
      >
        <header className={styles.header}>
          <div>
            <p className={styles.eyebrow}>LOGEEK CAPSULE STAND</p>
            <h2 id={titleId}>お題ガチャ</h2>
          </div>
          <button
            type="button"
            className={styles.close}
            aria-label="お題ガチャを閉じる"
            onClick={() => dialog.current?.close()}
          >
            ×
          </button>
        </header>
        <GachaContent key={contentKey} hintId={hintId} />
      </dialog>
    </div>
  );
}

export function DiscordGachaActivity() {
  const hintId = useId();
  return (
    <main className={styles.activity} aria-labelledby="activity-title">
      <div className={styles.activityPanel}>
        <header className={styles.header}>
          <div className={styles.activityIdentity}>
            <span className={styles.activityMark} aria-hidden="true">
              <svg viewBox="0 0 20 20" fill="none">
                <path
                  d="M10 2.5v4.8m0 5.4v4.8M2.5 10h4.8m5.4 0h4.8M5.1 5.1l2 2m5.8 5.8 2 2m0-9.8-2 2m-5.8 5.8-2 2"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
              </svg>
            </span>
            <div>
              <p className={styles.eyebrow}>LOGEEK / ACTIVITY</p>
              <h1 id="activity-title">お題ガチャ</h1>
            </div>
          </div>
        </header>
        <GachaContent hintId={hintId} activity />
      </div>
    </main>
  );
}
