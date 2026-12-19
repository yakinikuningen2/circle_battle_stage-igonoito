"use client";

import {
  categoryKeys,
  type PublicChallenge,
  webGachaConfirmResponseSchema,
  webGachaDraftResponseSchema,
  type WebGachaDraftResponse,
} from "@logeek/shared";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { guestSession, makeLogAuthClient, type LogAuthSession } from "@/lib/log-auth-client";
import { cancelGachaResume, readGachaResume, requestGachaResume } from "@/lib/log-gacha-resume";
import { Button } from "./ui/button";
import { LogGachaCatalog } from "./log-gacha-catalog";
import { LogGachaMachine } from "./log-gacha-machine";
import styles from "./log-gacha.module.css";

export const OPEN_LOG_GACHA_EVENT = "logeek:open-gacha";

const accountClient = makeLogAuthClient();
const labels = { theme: "テーマ", format: "制作形式", rule: "追加条件" };
type Phase = "idle" | "drawing" | "capsule" | "opening" | "revealed";
const status: Record<Phase, string> = {
  idle: "ハンドルを回して、カプセルを取り出そう。",
  drawing: "カプセルが転がり出ます。",
  capsule: "カプセルを押して開けよう。",
  opening: "カプセルを開けています。",
  revealed: "3つのお題が出ました。",
};

class GachaError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
async function request(action: "draw" | "confirm", payload: object) {
  const response = await fetch("/api/gacha/" + action, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(16_000),
  });
  const data: unknown = await response.json();
  if (!response.ok) {
    const contents = data as { error?: { message?: unknown } } | null;
    throw new GachaError(
      response.status,
      typeof contents?.error?.message === "string"
        ? contents.error.message
        : "通信を確認できませんでした。",
    );
  }
  return data;
}
function reducedMotion() {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function GachaLoginLink() {
  return (
    // Use full navigation for OAuth. Client-router prefetch must not start login.
    // eslint-disable-next-line @next/next/no-html-link-for-pages
    <a href="/api/auth/login" onClick={() => requestGachaResume(window)}>
      Discordでログイン
    </a>
  );
}
export function LogGacha({
  onStarted,
  onAuthRejected,
  showLauncher = true,
}: {
  onStarted: (challenge: PublicChallenge) => void;
  onAuthRejected: (message: string) => void;
  showLauncher?: boolean;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const capsule = useRef<HTMLButtonElement>(null);
  const resultTitle = useRef<HTMLHeadingElement>(null);
  const audio = useRef<AudioContext | null>(null);
  const pending = useRef(false);
  const epoch = useRef(0);
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [draft, setDraft] = useState<WebGachaDraftResponse>();
  const [started, setStarted] = useState(false);
  const [muted, setMuted] = useState(true);
  const [account, setAccount] = useState<LogAuthSession | "loading" | "unknown">("loading");
  const [message, setMessage] = useState("");

  const checkAccount = useCallback(async () => {
    const generation = epoch.current;
    setAccount("loading");
    try {
      const session = await accountClient.session();
      if (generation === epoch.current) setAccount(session);
    } catch {
      if (generation === epoch.current) setAccount("unknown");
    }
  }, []);
  const open = useCallback(
    async (trigger: HTMLButtonElement) => {
      if (!dialog.current || dialog.current.open) return;
      opener.current = trigger;
      cancelGachaResume(window);
      setDraft(undefined);
      setPhase("idle");
      setMessage("");
      setStarted(false);
      dialog.current.showModal();
      await checkAccount();
    },
    [checkAccount],
  );
  useEffect(() => {
    const openFromGallery = (event: Event) => {
      if (event instanceof CustomEvent && event.detail instanceof HTMLButtonElement) {
        void open(event.detail);
      }
    };
    window.addEventListener(OPEN_LOG_GACHA_EVENT, openFromGallery);
    return () => window.removeEventListener(OPEN_LOG_GACHA_EVENT, openFromGallery);
  }, [open]);
  // Keep the page (and the account's status notice) reachable until the
  // existing Discord session has actually been confirmed.
  useEffect(() => {
    const controller = new AbortController();
    void readGachaResume(
      window,
      new URL(window.location.href),
      accountClient.session,
      controller.signal,
    ).then((session) => {
      const modal = dialog.current;
      if (!session || controller.signal.aborted || !modal || modal.open) return;
      setAccount(session);
      modal.showModal();
    });
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (phase === "capsule") capsule.current?.focus({ preventScroll: true });
    if (phase === "revealed") resultTitle.current?.focus({ preventScroll: true });
    if (phase !== "drawing" && phase !== "opening") return;
    const timer = window.setTimeout(
      () => setPhase(phase === "drawing" ? "capsule" : "revealed"),
      reducedMotion() ? 0 : phase === "drawing" ? 1030 : 680,
    );
    return () => window.clearTimeout(timer);
  }, [phase]);
  useEffect(
    () => () => {
      void audio.current?.close().catch(() => {});
    },
    [],
  );

  const sound = (kind: "roll" | "open") => {
    if (muted || typeof AudioContext === "undefined") return;
    try {
      const context = (audio.current ??= new AudioContext());
      void context
        .resume()
        .then(() => {
          const tones = kind === "roll" ? [92, 115, 145] : [392, 588, 784];
          for (const [i, f] of tones.entries()) {
            const now = context.currentTime + i * 0.06;
            const osc = context.createOscillator(),
              gain = context.createGain();
            osc.type = kind === "roll" ? "triangle" : "sine";
            osc.frequency.setValueAtTime(f, now);
            gain.gain.setValueAtTime(0.001, now);
            gain.gain.exponentialRampToValueAtTime(0.035, now + 0.013);
            gain.gain.exponentialRampToValueAtTime(0.001, now + 0.12);
            osc.connect(gain).connect(context.destination);
            osc.start(now);
            osc.stop(now + 0.13);
          }
        })
        .catch(() => {});
    } catch {
      /* Sound is optional. */
    }
  };
  function failed(error: unknown, fallback: string) {
    if (error instanceof GachaError) {
      if (error.status === 401 || error.status === 403) {
        setAccount(guestSession);
        setMessage(error.message);
        onAuthRejected(error.message);
        return;
      }
      setMessage(error.message);
    } else setMessage(fallback);
  }
  const signedIn = typeof account !== "string" && account.authenticated;
  const guest = typeof account !== "string" && !account.authenticated;
  async function draw() {
    if (pending.current || !signedIn || started || (phase !== "idle" && phase !== "revealed"))
      return;
    pending.current = true;
    setBusy(true);
    setMessage("");
    try {
      const next = webGachaDraftResponseSchema.parse(await request("draw", {}));
      setDraft(next);
      setPhase(reducedMotion() ? "capsule" : "drawing");
      sound("roll");
    } catch (error) {
      failed(error, "お題を引けませんでした。もう一度お試しください。");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  async function confirm() {
    if (pending.current || !draft || phase !== "revealed" || !signedIn || started) return;
    pending.current = true;
    setBusy(true);
    setMessage("");
    try {
      const active = webGachaConfirmResponseSchema.parse(
        await request("confirm", { ticket: draft.ticket }),
      );
      setStarted(true);
      setMessage("開発中の挑戦として掲載しました。");
      onStarted(active);
    } catch (error) {
      failed(error, "登録結果を確認できません。同じお題で決定を再試行できます。");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <div className={showLauncher ? styles.launch : styles.dialogOnly}>
      {showLauncher && (
        <button
          type="button"
          aria-haspopup="dialog"
          className="header-nav-item"
          onClick={(event) => void open(event.currentTarget)}
        >
          お題ガシャ
        </button>
      )}
      <dialog
        ref={dialog}
        className={styles.dialog}
        aria-labelledby={id}
        onCancel={(event) => {
          if (pending.current) event.preventDefault();
        }}
        onClose={() => {
          epoch.current++;
          if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
          opener.current = null;
        }}
      >
        <header className={styles.header}>
          <div>
            <span>LOG / 開発アクティビティ</span>
            <h2 id={id}>お題ガシャ</h2>
          </div>
          <div className={styles.settings}>
            <Button
              variant="ghost"
              type="button"
              aria-pressed={!muted}
              onClick={() => setMuted(!muted)}
            >
              {muted ? "音：オフ" : "音：オン"}
            </Button>
            <Button
              variant="ghost"
              type="button"
              disabled={busy}
              onClick={() => {
                if (!pending.current) dialog.current?.close();
              }}
            >
              閉じる
            </Button>
          </div>
        </header>
        <LogGachaCatalog />
        {phase !== "revealed" && (
          <div className={styles.machineStage}>
            <div className={styles.apparatus}>
              <LogGachaMachine phase={phase} />
              {signedIn && phase === "idle" && (
                <button
                  type="button"
                  className={styles.handleTarget}
                  disabled={busy}
                  aria-label="ハンドルを回す"
                  onClick={() => void draw()}
                />
              )}
            </div>
            {(phase === "drawing" || phase === "capsule" || phase === "opening") && (
              <div className={styles.capsuleSlot}>
                <button
                  ref={capsule}
                  type="button"
                  className={styles.capsule}
                  data-phase={phase}
                  disabled={phase !== "capsule"}
                  aria-label="カプセルを開ける"
                  onClick={() => {
                    if (phase === "capsule") {
                      setPhase(reducedMotion() ? "revealed" : "opening");
                      sound("open");
                    }
                  }}
                >
                  <svg viewBox="0 0 72 72" aria-hidden="true" focusable="false">
                    <circle
                      className={styles.flash}
                      cx="36"
                      cy="36"
                      r="19"
                      fill="#f2eeff"
                      opacity="0"
                    />
                    <g className={styles.upper}>
                      <path
                        d="M13 36a23 23 0 0 1 46 0Z"
                        fill="#c0c7ff"
                        stroke="#525aa5"
                        strokeWidth="2.5"
                      />
                      <path
                        d="M22 28q4-7 12-8"
                        fill="none"
                        stroke="#f0f1ff"
                        strokeWidth="3"
                        strokeLinecap="round"
                      />
                    </g>
                    <path
                      className={styles.lower}
                      d="M13 36h46a23 23 0 0 1-46 0Z"
                      fill="#727dfa"
                      stroke="#525aa5"
                      strokeWidth="2.5"
                    />
                  </svg>
                </button>
              </div>
            )}
          </div>
        )}
        <p className={styles.status} role="status">
          {message ||
            (account === "loading"
              ? "ログイン状況を確認中…"
              : busy
                ? phase === "revealed" && draft
                  ? "処理中…"
                  : "お題を抽選中…"
                : status[phase])}
        </p>
        {guest && (
          <div className={styles.account}>
            <span>ガシャを引くには、現役LoGeekメンバーのDiscordログインが必要です。</span>
            <GachaLoginLink />
          </div>
        )}
        {account === "unknown" && (
          <Button type="button" variant="outline" onClick={() => void checkAccount()}>
            ログイン状況を再確認
          </Button>
        )}
        {signedIn && phase === "idle" && (
          <Button
            type="button"
            className={styles.primary}
            disabled={busy}
            onClick={() => void draw()}
          >
            ガシャを回す
          </Button>
        )}
        {phase === "revealed" && draft && (
          <section className={styles.results} aria-label="抽選結果">
            <h3 ref={resultTitle} tabIndex={-1} className={styles.resultTitle}>
              今回のお題
            </h3>
            <dl>
              {categoryKeys.map((key) => (
                <div key={key} className={styles.prompt}>
                  <dt>{labels[key]}</dt>
                  <dd>{draft.prompt[key]}</dd>
                </div>
              ))}
            </dl>
            {started ? (
              <strong className={styles.active}>開発中</strong>
            ) : (
              <>
                <p className={styles.disclosure} id={id + "-notice"}>
                  「{draft.displayName}
                  」として決定します。Discordの表示名・アバター、お題、開始時刻がギャラリーに公開されます。
                </p>
                <div className={styles.actions}>
                  <Button
                    type="button"
                    className={styles.primary}
                    aria-describedby={id + "-notice"}
                    disabled={busy || !signedIn}
                    onClick={() => void confirm()}
                  >
                    決定
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className={styles.secondary}
                    disabled={busy || !signedIn}
                    onClick={() => void draw()}
                  >
                    もう一度引く
                  </Button>
                </div>
              </>
            )}
          </section>
        )}
      </dialog>
    </div>
  );
}
