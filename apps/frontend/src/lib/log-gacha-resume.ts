import type { LogAuthSession } from "./log-auth-client";

const resumeKey = "logeek:resume-gacha";
type StorageWindow = Pick<Window, "sessionStorage">;

export function requestGachaResume(browser: StorageWindow) {
  try {
    browser.sessionStorage.setItem(resumeKey, "1");
  } catch {
    /* The user can reopen manually. */
  }
}

export function cancelGachaResume(browser: StorageWindow) {
  try {
    browser.sessionStorage.removeItem(resumeKey);
  } catch {
    /* Storage may be blocked. */
  }
}

export async function readGachaResume(
  browser: StorageWindow,
  url: URL,
  getSession: (signal: AbortSignal) => Promise<LogAuthSession>,
  signal: AbortSignal,
) {
  if (url.searchParams.has("authError")) {
    cancelGachaResume(browser);
    return null;
  }
  try {
    if (signal.aborted || browser.sessionStorage.getItem(resumeKey) !== "1") return null;
    const session = await getSession(signal);
    // The callback notice can cancel while the request is in flight. Do not
    // spend a valid resume on React StrictMode's discarded first effect.
    if (signal.aborted || browser.sessionStorage.getItem(resumeKey) !== "1") return null;
    cancelGachaResume(browser);
    return session.authenticated ? session : null;
  } catch {
    if (!signal.aborted) cancelGachaResume(browser);
    return null;
  }
}
