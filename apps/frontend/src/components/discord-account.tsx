"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  guestSession,
  makeLogAuthClient,
  readAuthNotice,
  sessionChangeKey,
  type LogAuthSession,
} from "@/lib/log-auth-client";
import { cancelGachaResume } from "@/lib/log-gacha-resume";
import styles from "./discord-account.module.css";

const client = makeLogAuthClient();
const refreshIntervalMs = 60_000;
type AccountState = LogAuthSession | "checking" | "unavailable";

export function DiscordAccount({ pathname }: { pathname: string }) {
  const [session, setSession] = useState<AccountState>("checking");
  const [callbackNotice, setCallbackNotice] = useState("");
  const [logoutNotice, setLogoutNotice] = useState("");
  const [pending, setPending] = useState(false);
  const noticePath = useRef<string | null>(null);
  const sessionRequest = useRef<AbortController | null>(null);
  const signingOut = useRef(false);

  const refresh = useCallback(async (preserveCallbackNotice = false) => {
    if (signingOut.current) return;
    sessionRequest.current?.abort();
    const request = new AbortController();
    sessionRequest.current = request;
    try {
      const next = await client.session(request.signal);
      if (request.signal.aborted) return;
      setSession(next);
      if (next.authenticated && !preserveCallbackNotice) setCallbackNotice("");
    } catch {
      // A failed check is not confirmation that the local session has expired.
      if (!request.signal.aborted) setSession("unavailable");
    } finally {
      if (sessionRequest.current === request) sessionRequest.current = null;
    }
  }, []);

  useEffect(() => {
    const result = readAuthNotice(new URL(window.location.href));
    if (result) {
      cancelGachaResume(window);
      noticePath.current = result.message ? pathname : null;
      setCallbackNotice(result.message);
      window.history.replaceState(window.history.state, "", result.path);
    } else if (noticePath.current !== pathname) {
      noticePath.current = null;
      setCallbackNotice("");
    }
    void refresh(noticePath.current === pathname);
  }, [pathname, refresh]);

  useEffect(() => {
    const refreshIfVisible = () => {
      if (document.visibilityState !== "hidden") void refresh();
    };
    const observeLogout = (event: StorageEvent) => {
      if (event.key === sessionChangeKey) void refresh();
    };
    window.addEventListener("focus", refreshIfVisible);
    window.addEventListener("pageshow", refreshIfVisible);
    window.addEventListener("storage", observeLogout);
    document.addEventListener("visibilitychange", refreshIfVisible);
    return () => {
      sessionRequest.current?.abort();
      window.removeEventListener("focus", refreshIfVisible);
      window.removeEventListener("pageshow", refreshIfVisible);
      window.removeEventListener("storage", observeLogout);
      document.removeEventListener("visibilitychange", refreshIfVisible);
    };
  }, [refresh]);

  const unavailable = session === "unavailable";
  const signedIn = typeof session !== "string" && session.authenticated;
  const shouldPoll = signedIn || unavailable;
  useEffect(() => {
    if (!shouldPoll) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") void refresh();
    }, refreshIntervalMs);
    return () => window.clearInterval(timer);
  }, [shouldPoll, refresh]);

  async function signOut() {
    if (signingOut.current) return;
    signingOut.current = true;
    sessionRequest.current?.abort();
    setPending(true);
    setCallbackNotice("");
    setLogoutNotice("");
    try {
      await client.logout();
      setSession(guestSession);
      try {
        // Only an update signal, never login state or credentials. Other tabs recheck the server.
        window.localStorage.setItem(sessionChangeKey, String(Date.now()));
      } catch {
        // Storage can be denied; focus and visibility still refresh the session.
      }
    } catch {
      setLogoutNotice("ログアウトを確認できませんでした。もう一度お試しください。");
    } finally {
      signingOut.current = false;
      setPending(false);
    }
  }

  return (
    <div className={styles.account}>
      <div className={styles.controls}>
        {signedIn && (
          <span className={styles.displayName} title={session.displayName}>
            <span className="sr-only">Discordログイン中：</span>
            {session.displayName}
          </span>
        )}
        {unavailable && (
          <button
            className={styles.action}
            type="button"
            onClick={() => void refresh()}
            disabled={pending}
          >
            再確認
          </button>
        )}
        {(signedIn || unavailable) && (
          <button
            className={styles.action}
            type="button"
            onClick={() => void signOut()}
            disabled={pending}
          >
            ログアウト
          </button>
        )}
        {typeof session !== "string" && !session.authenticated && (
          // Use full navigation for OAuth; a client-router prefetch would start login.
          // eslint-disable-next-line @next/next/no-html-link-for-pages
          <a href="/api/auth/login" className={styles.action} aria-label="log：Discordでログイン">
            log
          </a>
        )}
      </div>
      {(callbackNotice || logoutNotice || unavailable) && (
        <p className={styles.notice} role="status">
          {logoutNotice || callbackNotice || "ログイン状況を確認できませんでした。"}
        </p>
      )}
    </div>
  );
}
