"use client";

import { categories, categoryKeys } from "@logeek/shared";
import { motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "./ui/button";
import { LogGachaMachine } from "./log-gacha-machine";
import {
  isSameLogGachaSession,
  LogGachaRequestError,
  makeLogGachaClient,
  submitReviewedLogGachaDraft,
  type LogGachaClient,
  type LogGachaDraft,
  type LogGachaResult,
  type LogGachaSession,
} from "../lib/log-gacha-client";
import styles from "./log-gacha.module.css";

const productionClient = makeLogGachaClient();
const DRAW_MS = 1150;
const OPEN_MS = 850;
type Phase = "idle" | "drawing" | "capsule" | "opening" | "revealed";
type Auth = "checking" | "signed-in" | "signed-out" | "unavailable";
type Action = "draw" | "confirm" | "retire" | "logout";
type Account = Extract<LogGachaSession, { authenticated: true }>;
const identityChanged = "ログイン中のアカウントが変わりました。お題を引き直してください。";
const isBlockingAction = (action: Action | null) => action !== null && action !== "draw";

export function logGachaConfirmationMessage(result: LogGachaResult) {
  return result.notification === "sent"
    ? "開発中として掲載しました。"
    : "開発中として掲載されています。Discordへの通知は確認できませんでした。";
}

export function logGachaEntry(search: string) {
  const params = new URLSearchParams(search);
  const errors: Record<string, string> = {
    forbidden: "このガチャを利用できるサーバー・ロールを確認してください。",
    signin: "Discordでログインできませんでした。もう一度お試しください。",
    unavailable: "Discordとの接続を確認できませんでした。",
  };
  const error = params.get("gachaError");
  return {
    open: params.get("gacha") === "1",
    error: error && Object.hasOwn(errors, error) ? errors[error] : "",
  };
}

export function logGachaPhase(
  phase: Phase,
  action: "draw" | "open" | "motion-finished",
  reduce = false,
): Phase {
  if (action === "draw" && (phase === "idle" || phase === "revealed"))
    return reduce ? "capsule" : "drawing";
  if (action === "open" && phase === "capsule") return reduce ? "revealed" : "opening";
  if (action === "motion-finished" && phase === "drawing") return "capsule";
  if (action === "motion-finished" && phase === "opening") return "revealed";
  return phase;
}

const stageStatus: Record<Phase, string> = {
  idle: "ハンドルを回すと、お題のカプセルが出てきます。",
  drawing: "カプセルが落ちてきます。",
  capsule: "出てきたカプセルを押して開けよう。",
  opening: "カプセルを開けています。",
  revealed: "3つのお題が出ました。",
};

function CapsuleButton({
  phase,
  reduce,
  buttonRef,
  onOpen,
}: {
  phase: Phase;
  reduce: boolean;
  buttonRef: React.Ref<HTMLButtonElement>;
  onOpen: () => void;
}) {
  const rolling = phase === "drawing" && !reduce;
  const opening = phase === "opening" && !reduce;
  return (
    <motion.button
      ref={buttonRef}
      className={styles.capsule}
      type="button"
      disabled={phase !== "capsule"}
      aria-label="カプセルを開ける"
      onClick={onOpen}
      initial={rolling ? { x: 0, y: -68, opacity: 0, rotate: -105 } : false}
      animate={
        rolling
          ? {
              x: [0, 0, 25, 5],
              y: [-68, -68, -9, 0],
              rotate: [-105, -105, 26, 0],
              opacity: [0, 0, 1, 1],
            }
          : { x: 5, y: 0, rotate: 0, opacity: 1 }
      }
      transition={
        rolling ? { duration: 1.08, times: [0, 0.46, 0.83, 1], ease: "easeInOut" } : { duration: 0 }
      }
    >
      <svg viewBox="0 0 72 72" aria-hidden="true" focusable="false">
        <motion.circle
          cx="36"
          cy="36"
          r="14"
          fill="#e5e7ff"
          opacity="0"
          animate={
            opening
              ? { scale: [0.25, 0.5, 1.65, 1.95], opacity: [0, 0, 0.9, 0] }
              : { scale: 0, opacity: 0 }
          }
          transition={opening ? { duration: 0.66, times: [0, 0.3, 0.62, 1] } : { duration: 0 }}
        />
        <motion.g
          animate={opening ? { y: [0, -1, -17, -19], opacity: [1, 1, 1, 0] } : { y: 0, opacity: 1 }}
          transition={opening ? { duration: 0.69, times: [0, 0.28, 0.72, 1] } : { duration: 0 }}
        >
          <path d="M13 36a23 23 0 0 1 46 0Z" fill="#c0c7ff" stroke="#525aa5" strokeWidth="2.5" />
          <path
            d="M22 28q4-7 12-8"
            fill="none"
            stroke="#f0f1ff"
            strokeWidth="3"
            strokeLinecap="round"
          />
        </motion.g>
        <motion.g
          animate={opening ? { y: [0, 1, 17, 19], opacity: [1, 1, 1, 0] } : { y: 0, opacity: 1 }}
          transition={opening ? { duration: 0.69, times: [0, 0.28, 0.72, 1] } : { duration: 0 }}
        >
          <path d="M13 36h46a23 23 0 0 1-46 0Z" fill="#727dfa" stroke="#525aa5" strokeWidth="2.5" />
        </motion.g>
        <motion.path
          d="M13 36h46"
          fill="none"
          stroke="#e8edff"
          strokeWidth="2.5"
          strokeLinecap="round"
          animate={opening ? { opacity: [0.5, 1, 0] } : { opacity: 0.6 }}
          transition={opening ? { duration: 0.55 } : { duration: 0 }}
        />
      </svg>
    </motion.button>
  );
}

export function LogGacha({
  client = productionClient,
  onChallengeChanged,
}: {
  client?: LogGachaClient;
  onChallengeChanged?: () => void;
}) {
  const titleId = useId();
  const disclosureId = useId();
  const modal = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const capsule = useRef<HTMLButtonElement>(null);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const audio = useRef<AudioContext | null>(null);
  const action = useRef<Action | null>(null);
  const generation = useRef(0);
  const openCheck = useRef(false);
  const reduced = useReducedMotion() === true;
  const [auth, setAuth] = useState<Auth>("checking");
  const [account, setAccount] = useState<Account | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [prompt, setPrompt] = useState<LogGachaDraft>();
  const [started, setStarted] = useState<LogGachaResult>();
  const [confirmRetirement, setConfirmRetirement] = useState(false);
  const [pending, setPending] = useState<Action | null>(null);
  const [opened, setOpened] = useState(false);
  const [muted, setMuted] = useState(true);
  const [message, setMessage] = useState("");

  const applySession = useCallback((result: LogGachaSession) => {
    setAuth(result.authenticated ? "signed-in" : "signed-out");
    setAccount(result.authenticated ? result : null);
  }, []);

  const checkSession = useCallback(
    async (epoch: number) => {
      setAuth("checking");
      setAccount(null);
      try {
        const result = await client.session();
        if (generation.current === epoch) applySession(result);
      } catch {
        if (generation.current === epoch) setAuth("unavailable");
      }
    },
    [applySession, client],
  );

  const open = useCallback(
    (initialError = "") => {
      const dialog = modal.current;
      if (!dialog || dialog.open) return;
      const epoch = ++generation.current;
      setMessage(initialError);
      setPhase("idle");
      setPrompt(undefined);
      setStarted(undefined);
      setConfirmRetirement(false);
      setPending(null);
      action.current = null;
      setOpened(true);
      dialog.showModal();
      void checkSession(epoch);
    },
    [checkSession],
  );

  useEffect(() => {
    if (openCheck.current) return;
    openCheck.current = true;
    const url = new URL(window.location.href);
    const entry = logGachaEntry(url.search);
    if (!entry.open) return;
    url.searchParams.delete("gacha");
    url.searchParams.delete("gachaError");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    open(entry.error);
  }, [open]);

  useEffect(() => {
    if (!opened || (phase !== "drawing" && phase !== "opening")) return;
    const timer = window.setTimeout(
      () => {
        setPhase((current) => logGachaPhase(current, "motion-finished"));
      },
      reduced ? 0 : phase === "drawing" ? DRAW_MS : OPEN_MS,
    );
    return () => window.clearTimeout(timer);
  }, [opened, phase, reduced]);

  useEffect(() => {
    if (phase === "capsule") capsule.current?.focus({ preventScroll: true });
    if (phase === "revealed") resultHeading.current?.focus({ preventScroll: true });
  }, [phase]);

  useEffect(
    () => () => {
      void audio.current?.close().catch(() => {});
    },
    [],
  );

  const sound = (kind: "roll" | "open") => {
    if (muted || reduced || typeof AudioContext === "undefined") return;
    try {
      const context = (audio.current ??= new AudioContext());
      void context
        .resume()
        .then(() => {
          const notes = kind === "roll" ? [91, 113, 145] : [392, 587, 784];
          for (const [index, hz] of notes.entries()) {
            const start = context.currentTime + index * 0.065;
            const oscillator = context.createOscillator(),
              volume = context.createGain();
            oscillator.type = kind === "roll" ? "triangle" : "sine";
            oscillator.frequency.setValueAtTime(hz, start);
            volume.gain.setValueAtTime(0.001, start);
            volume.gain.exponentialRampToValueAtTime(0.042, start + 0.012);
            volume.gain.exponentialRampToValueAtTime(0.001, start + 0.13);
            oscillator.connect(volume).connect(context.destination);
            oscillator.start(start);
            oscillator.stop(start + 0.14);
          }
        })
        .catch(() => {});
    } catch {
      /* Sound is an optional enhancement. */
    }
  };

  const handleError = (error: unknown) => {
    if (error instanceof LogGachaRequestError) {
      if (error.status === 401) {
        applySession({ authenticated: false });
        setPrompt(undefined);
        setPhase("idle");
        setConfirmRetirement(false);
      }
      setMessage(error.message);
    } else setMessage("通信を確認できませんでした。もう一度お試しください。");
  };

  const draw = async () => {
    if (
      action.current ||
      auth !== "signed-in" ||
      !account ||
      account.activeChallenge ||
      started ||
      (phase !== "idle" && phase !== "revealed")
    )
      return;
    const epoch = generation.current;
    action.current = "draw";
    setPending("draw");
    setMessage("");
    sound("roll");
    try {
      const next = await client.draw();
      if (generation.current !== epoch) return;
      if (!isSameLogGachaSession(next, account)) {
        setMessage("ログイン中のアカウントが変わりました。決定前に表示名を確認してください。");
      }
      setAccount({
        authenticated: true,
        accountRevision: next.accountRevision,
        displayName: next.displayName,
        activeChallenge: null,
      });
      setPrompt(next);
      setPhase(logGachaPhase(phase, "draw", reduced));
    } catch (error) {
      if (generation.current === epoch) {
        handleError(error);
        if (error instanceof LogGachaRequestError && error.status === 409) {
          setPrompt(undefined);
          setPhase("idle");
          await checkSession(epoch);
        }
      }
    } finally {
      if (generation.current === epoch) {
        action.current = null;
        setPending(null);
      }
    }
  };
  const openCapsule = () => {
    if (phase !== "capsule") return;
    sound("open");
    setPhase((current) => logGachaPhase(current, "open", reduced));
  };
  const confirm = async () => {
    if (action.current || auth !== "signed-in" || !prompt || phase !== "revealed" || started)
      return;
    const epoch = generation.current;
    action.current = "confirm";
    setPending("confirm");
    setMessage("");
    try {
      const outcome = await submitReviewedLogGachaDraft(client, prompt);
      if (generation.current !== epoch) return;
      if (outcome.kind === "session-changed") {
        applySession(outcome.session);
        setPrompt(undefined);
        setPhase("idle");
        setMessage(identityChanged);
        return;
      }
      setStarted(outcome.result);
      setMessage(logGachaConfirmationMessage(outcome.result));
      onChallengeChanged?.();
    } catch (error) {
      if (generation.current === epoch) handleError(error);
    } finally {
      if (generation.current === epoch) {
        action.current = null;
        setPending(null);
      }
    }
  };

  const logout = async () => {
    if (action.current || auth !== "signed-in") return;
    const epoch = generation.current;
    action.current = "logout";
    setPending("logout");
    try {
      await client.logout();
      if (generation.current !== epoch) return;
      applySession({ authenticated: false });
      setPrompt(undefined);
      setPhase("idle");
      setStarted(undefined);
      setConfirmRetirement(false);
      setMessage("別のアカウントを使う場合は、Discordで切り替えてからログインしてください。");
    } catch (error) {
      if (generation.current === epoch) handleError(error);
    } finally {
      if (generation.current === epoch) {
        action.current = null;
        setPending(null);
      }
    }
  };

  const retire = async () => {
    const active = account?.activeChallenge;
    if (action.current || !account || !active || !confirmRetirement) return;
    const epoch = generation.current;
    action.current = "retire";
    setPending("retire");
    setMessage("");
    try {
      await client.retire(active.id, account.accountRevision);
      if (generation.current !== epoch) return;
      setAccount({ ...account, activeChallenge: null });
      setConfirmRetirement(false);
      setMessage("挑戦をリタイアしました。");
      onChallengeChanged?.();
    } catch (error) {
      if (generation.current === epoch) {
        handleError(error);
        if (error instanceof LogGachaRequestError && error.status === 409) {
          setConfirmRetirement(false);
          await checkSession(epoch);
        }
      }
    } finally {
      if (generation.current === epoch) {
        action.current = null;
        setPending(null);
      }
    }
  };

  const active = auth === "signed-in" ? account?.activeChallenge : null;

  return (
    <div className={styles.launch}>
      <Button
        ref={trigger}
        type="button"
        className={styles.trigger}
        aria-haspopup="dialog"
        onClick={() => open()}
      >
        お題ガチャ
      </Button>
      <dialog
        ref={modal}
        className={styles.dialog}
        aria-labelledby={titleId}
        onCancel={(event) => {
          if (isBlockingAction(action.current)) event.preventDefault();
        }}
        onClose={() => {
          generation.current++;
          action.current = null;
          setOpened(false);
          trigger.current?.focus();
        }}
      >
        <header className={styles.header}>
          <div>
            <span>LOG / 開発アクティビティ</span>
            <h2 id={titleId}>お題ガチャ</h2>
          </div>
          <div className={styles.settings}>
            <Button
              variant="ghost"
              size="sm"
              type="button"
              aria-pressed={!muted}
              onClick={() => setMuted(!muted)}
            >
              効果音：{muted ? "オフ" : "オン"}
            </Button>
            <Button
              variant="ghost"
              size="icon"
              type="button"
              aria-label="お題ガチャを閉じる"
              disabled={isBlockingAction(pending)}
              onClick={() => modal.current?.close()}
            >
              ×
            </Button>
          </div>
        </header>
        {opened && phase !== "revealed" && !active && (
          <div className={styles.machineStage}>
            <motion.div
              className={styles.apparatus}
              initial={reduced ? false : { y: 18, scale: 0.87, opacity: 0 }}
              animate={{ y: 0, scale: 1, opacity: 1 }}
              transition={{ type: "spring", stiffness: 295, damping: 16 }}
            >
              <LogGachaMachine phase={phase} />
              {auth === "signed-in" && phase === "idle" && pending === null && (
                <button
                  className={styles.handleTarget}
                  type="button"
                  tabIndex={-1}
                  aria-label="筐体のハンドルを回す"
                  onClick={() => void draw()}
                />
              )}
            </motion.div>
            {phase !== "idle" && (
              <div className={styles.capsuleSlot}>
                <CapsuleButton
                  phase={phase}
                  reduce={reduced}
                  buttonRef={capsule}
                  onOpen={openCapsule}
                />
              </div>
            )}
          </div>
        )}
        <p className={styles.status} role="status" aria-live="polite">
          {message ||
            (auth === "checking"
              ? "Discordログインを確認しています…"
              : pending === "draw"
                ? "お題を抽選しています…"
                : pending === "confirm"
                  ? "お題を登録しています…"
                  : pending === "retire"
                    ? "挑戦を終了しています…"
                    : pending === "logout"
                      ? "LOGからログアウトしています…"
                      : active
                        ? "開発中の挑戦があります。"
                        : stageStatus[phase])}
        </p>
        {phase === "revealed" && prompt && (
          <section className={styles.results} aria-label="抽選結果">
            <h3 className={styles.resultTitle} ref={resultHeading} tabIndex={-1}>
              今回のお題
            </h3>
            <dl>
              {categoryKeys.map((key, index) => (
                <motion.div
                  key={key}
                  className={styles.prompt}
                  initial={reduced ? false : { y: 17, scale: 0.91, opacity: 0 }}
                  animate={{ y: 0, scale: 1, opacity: 1 }}
                  transition={
                    reduced
                      ? { duration: 0 }
                      : { duration: 0.24, delay: index * 0.12, ease: "easeOut" }
                  }
                >
                  <dt>{categories[key]}</dt>
                  <dd>{prompt.prompt[key]}</dd>
                </motion.div>
              ))}
            </dl>
            {started && <strong className={styles.active}>開発中</strong>}
          </section>
        )}

        {auth === "signed-out" && (
          <Button asChild className={styles.primary}>
            {/* OAuth needs a full-page redirect, not a Next route prefetch. */}
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
            <a href="/api/gacha/login">Discordでログイン</a>
          </Button>
        )}
        {auth === "unavailable" && (
          <Button
            className={styles.primary}
            type="button"
            onClick={() => void checkSession(generation.current)}
          >
            接続を再確認
          </Button>
        )}
        {auth === "signed-in" && phase === "idle" && !active && (
          <Button
            className={styles.primary}
            disabled={pending !== null}
            type="button"
            onClick={() => void draw()}
          >
            ハンドルを回す
          </Button>
        )}
        {active && (
          <section className={styles.results} aria-label="開発中の挑戦">
            <h3 className={styles.resultTitle}>開発中の挑戦</h3>
            <p>{[active.theme, active.format, active.rule].join(" × ")}</p>
            {confirmRetirement ? (
              <>
                <p id={disclosureId} className={styles.disclosure}>
                  リタイアすると、このお題はギャラリーの開発中一覧から取り除かれます。
                </p>
                <div className={styles.actions}>
                  <Button
                    variant="destructive"
                    type="button"
                    disabled={pending !== null}
                    aria-describedby={disclosureId}
                    onClick={() => void retire()}
                  >
                    リタイアを確定
                  </Button>
                  <Button
                    variant="outline"
                    className={styles.secondary}
                    type="button"
                    disabled={pending !== null}
                    onClick={() => setConfirmRetirement(false)}
                  >
                    やめる
                  </Button>
                </div>
              </>
            ) : (
              <Button
                className={styles.secondary}
                variant="outline"
                type="button"
                disabled={pending !== null}
                onClick={() => setConfirmRetirement(true)}
              >
                リタイアする
              </Button>
            )}
          </section>
        )}
        {phase === "revealed" && auth === "signed-in" && (
          <>
            <p className={styles.disclosure} id={disclosureId}>
              {prompt && (
                <>
                  このお題を <strong>{prompt.displayName}</strong> の挑戦として登録します。{" "}
                </>
              )}
              決定すると、Discordの表示名・アバター・お題・開始時刻がギャラリーに公開され、Discordにも挑戦開始を通知します。
            </p>
            <div className={styles.actions}>
              <Button
                className={styles.primary}
                aria-describedby={disclosureId}
                type="button"
                disabled={Boolean(started || pending)}
                onClick={() => void confirm()}
              >
                決定
              </Button>
              <Button
                className={styles.secondary}
                variant="outline"
                type="button"
                disabled={Boolean(started || pending)}
                onClick={() => void draw()}
              >
                もう一度引く
              </Button>
            </div>
          </>
        )}
        {auth === "signed-in" && account && (
          <footer className={styles.account}>
            <span>ログイン中：{account.displayName}</span>
            <Button
              variant="ghost"
              size="sm"
              type="button"
              disabled={pending !== null}
              onClick={() => void logout()}
            >
              ログアウト
            </Button>
          </footer>
        )}
      </dialog>
    </div>
  );
}
