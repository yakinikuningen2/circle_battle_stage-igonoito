import { describe, expect, it, vi } from "vitest";
import { readAuthNotice, type LogAuthSession } from "./log-auth-client";
import { cancelGachaResume, readGachaResume, requestGachaResume } from "./log-gacha-resume";

const root = new URL("https://log.example.test/");
const signedIn = { authenticated: true, displayName: "fixture" } as const;
function browser() {
  const items = new Map<string, string>();
  return {
    sessionStorage: {
      setItem: (key: string, value: string) => void items.set(key, value),
      getItem: (key: string) => items.get(key) ?? null,
      removeItem: (key: string) => void items.delete(key),
    } as Storage,
  };
}

describe("Reopening the LOG gacha after Discord sign-in", () => {
  it("requires a prior request and confirmed session, and opens only once across refreshes", async () => {
    const b = browser();
    const session = vi.fn(async () => signedIn);
    const { signal } = new AbortController();
    expect(await readGachaResume(b, root, session, signal)).toBeNull();
    expect(session).not.toHaveBeenCalled();
    requestGachaResume(b);
    expect(await readGachaResume(b, root, session, signal)).toEqual(signedIn);
    expect(await readGachaResume(b, root, session, signal)).toBeNull();
    expect(session).toHaveBeenCalledTimes(1);
  });

  it.each(["signin", "forbidden", "unavailable"])(
    "preserves the existing %s notice, without opening for a previous authenticated session",
    async (kind) => {
      const bad = new URL("/?authError=" + kind, root);
      const prior = vi.fn(async () => signedIn);
      const { signal } = new AbortController();
      const b = browser();
      requestGachaResume(b);
      expect(await readGachaResume(b, bad, prior, signal)).toBeNull();
      expect(readAuthNotice(bad)?.message).toBeTruthy();
      expect(await readGachaResume(b, root, prior, signal)).toBeNull();
      expect(prior).not.toHaveBeenCalled();
    },
  );

  it("honors the header's notice even after it cleans the URL", async () => {
    const b = browser();
    requestGachaResume(b);
    cancelGachaResume(b); // DiscordAccount does this immediately before replaceState.
    const prior = vi.fn(async () => signedIn);
    expect(await readGachaResume(b, root, prior, new AbortController().signal)).toBeNull();
    expect(prior).not.toHaveBeenCalled();
  });

  it("does not consume the pending request when StrictMode aborts the first effect", async () => {
    const b = browser();
    requestGachaResume(b);
    const first = new AbortController();
    let finish!: (session: LogAuthSession) => void;
    const initial = readGachaResume(
      b,
      root,
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
      first.signal,
    );
    first.abort();
    finish(signedIn);
    expect(await initial).toBeNull();
    expect(
      await readGachaResume(b, root, async () => signedIn, new AbortController().signal),
    ).toEqual(signedIn);
  });

  it("handles a logged-out or unavailable session without opening later on refresh", async () => {
    const b = browser();
    const { signal } = new AbortController();
    requestGachaResume(b);
    expect(
      await readGachaResume(b, root, async () => ({ authenticated: false }), signal),
    ).toBeNull();
    expect(await readGachaResume(b, root, async () => signedIn, signal)).toBeNull();
    requestGachaResume(b);
    expect(
      await readGachaResume(
        b,
        root,
        async () => {
          throw new Error("unavailable");
        },
        signal,
      ),
    ).toBeNull();
    expect(await readGachaResume(b, root, async () => signedIn, signal)).toBeNull();
  });
});
