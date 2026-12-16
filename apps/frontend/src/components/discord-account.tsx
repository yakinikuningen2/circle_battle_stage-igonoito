"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  guestSession,
  makeLogAuthClient,
  readAuthNotice,
  sessionChangeKey,
  type LogAuthSession,
} from "@/lib/log-auth-client";
import styles from "./discord-account.module.css";

const client = makeLogAuthClient();
const refreshIntervalMs = 60_000;

export function DiscordAccount({ pathname }: { pathname: string }) {
  const [session, setSession] = useState<LogAuthSession>(guestSession);
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);
  const sessionRequest = useRef<AbortController | null>(null);
  const signingOut = useRef(false);

  const refresh = useCallback(async () => {
    if (signingOut.current) return;
    sessionRequest.current?.abort();
    const request = new AbortController();
    sessionRequest.current = request;
    try {
      const next = await client.session(request.signal);
      if (!request.signal.aborted) setSession(next);
    } catch {
      // Auth must never block the public gallery, even if the auth service is down.
      if (!request.signal.aborted) setSession(guestSession);
    } finally {
      if (sessionRequest.current === request) sessionRequest.current = null;
    }
  }, []);

  useEffect(() => {
    const result = readAuthNotice(new URL(window.location.href));
    if (result) {
      setNotice(result.message);
      window.history.replaceState(window.history.state, "", result.path);
    }
    void refresh();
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

  useEffect(() => {
    if (!session.authenticated) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") void refresh();
    }, refreshIntervalMs);
    return () => window.clearInterval(timer);
  }, [session.authenticated, refresh]);

  async function signOut() {
    if (signingOut.current) return;
    signingOut.current = true;
    sessionRequest.current?.abort();
    setPending(true);
    setNotice("");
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
      setNotice("ログアウトを確認できませんでした。もう一度お試しください。");
    } finally {
      signingOut.current = false;
      setPending(false);
    }
  }

  return (
    <div className={styles.account}>
      <div className={styles.controls}>
        {session.authenticated ? (
          <>
            <span className={styles.displayName} title={session.displayName}>
              <span className="sr-only">Discordログイン中：</span>
              {session.displayName}
            </span>
            <button
              className={styles.action}
              type="button"
              onClick={() => void signOut()}
              disabled={pending}
            >
              ログアウト
            </button>
          </>
        ) : (
          // Use full navigation for OAuth; a client-router prefetch would start login.
          // eslint-disable-next-line @next/next/no-html-link-for-pages
          <a href="/api/auth/login" className={styles.action}>
            Discordでログイン
          </a>
        )}
      </div>
      {notice && (
        <p className={styles.notice} role="status">
          {notice}
        </p>
      )}
    </div>
  );
}
