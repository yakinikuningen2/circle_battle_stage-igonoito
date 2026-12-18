"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  postTeamSchema,
  postUrlInputSchema,
  TEAM_NAME_MAX_LENGTH,
  type PostResponse,
} from "@logeek/shared";
import {
  editablePostFields,
  loadOwnedPostForEditing,
  saveOwnedPostForEditing,
  type EditablePost,
  type LoadResult,
  type SaveFailure,
} from "@/lib/owned-post-client";
import { sessionChangeKey } from "@/lib/log-auth-client";

const SAVE_MESSAGES: Record<SaveFailure, string> = {
  relogin: "編集にはDiscordでの再ログインが必要です。入力はこの画面に残っています。",
  denied: "このリクエストでは作品を編集できませんでした。",
  "not-found": "編集できる作品が見つかりませんでした。",
  input: "保存できませんでした。入力内容を確認してください。",
  "not-saved": "変更は保存されませんでした。時間をおいてからもう一度お試しください。",
  unconfirmed:
    "保存結果を確認できませんでした。再送信する前にページを再読み込みして、変更が反映されているか確認してください。",
};

type EditorDraft = Pick<EditablePost, "title" | "comment" | "url"> & {
  teamName: string;
  teamMembers: string;
};

type DrawerEditor = {
  onSaved?: (post: PostResponse) => void;
  onSavingChange?: (saving: boolean) => void;
};

export function OwnedPostEditor({ postId, drawer }: { postId: string; drawer?: DrawerEditor }) {
  const launch = useRef<HTMLButtonElement>(null);
  const writeInFlight = useRef(false);
  const [notice, setNotice] = useState("");
  const [loadResult, setLoadResult] = useState<LoadResult>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [draft, setDraft] = useState<EditorDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [blocked, setBlocked] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void loadOwnedPostForEditing(postId, controller.signal).then((result) => {
      if (!controller.signal.aborted) setLoadResult(result);
    });
    const onLogout = (event: StorageEvent) => {
      if (event.key !== sessionChangeKey || !event.newValue) return;
      controller.abort();
      setLoadResult(null);
      setDraft(null);
      setNotice("");
    };
    const onRestore = (event: PageTransitionEvent) => {
      if (event.persisted) setLoadAttempt((n) => n + 1);
    };
    window.addEventListener("storage", onLogout);
    window.addEventListener("pageshow", onRestore);
    return () => {
      controller.abort();
      window.removeEventListener("storage", onLogout);
      window.removeEventListener("pageshow", onRestore);
    };
  }, [postId, loadAttempt]);

  if (loadResult === "unavailable") {
    if (drawer) return null;
    return (
      <section className="grid min-w-0 gap-3">
        <p role="status">編集情報を読み込めませんでした。時間をおいてもう一度お試しください。</p>
        <div>
          <button
            className="action-link"
            type="button"
            onClick={() => {
              setLoadResult(null);
              setLoadAttempt((attempt) => attempt + 1);
            }}
          >
            再読み込み
          </button>
        </div>
      </section>
    );
  }
  if (!loadResult) return null;
  const original = loadResult;

  function returnToSummary() {
    setDraft(null);
    if (drawer) window.requestAnimationFrame(() => launch.current?.focus());
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || !original || writeInFlight.current || blocked) return;
    const url = draft.url.trim();
    if (!draft.title.trim()) {
      setError("タイトルを入力してください。");
      return;
    }
    const checkedUrl = postUrlInputSchema.safeParse(url);
    if (!checkedUrl.success) {
      setError(checkedUrl.error.issues[0]?.message ?? "公開用の作品URLを入力してください。");
      return;
    }
    if (draft.title.trim().length > 100 || draft.comment.trim().length > 500) {
      setError("タイトルは100文字、紹介文は500文字以内で入力してください。");
      return;
    }
    const members = draft.teamMembers
      .split(/[\r\n,、，]+/u)
      .map((name) => name.trim())
      .filter(Boolean);
    const name = draft.teamName.trim();
    let team: EditablePost["team"] = null;
    if (name || members.length) {
      const parsedTeam = postTeamSchema.safeParse({ name, members });
      if (!parsedTeam.success) {
        setError(parsedTeam.error.issues[0]?.message ?? "チーム情報を確認してください。");
        return;
      }
      team = parsedTeam.data;
    }
    const change: Partial<EditablePost> = {};
    if (JSON.stringify(team) !== JSON.stringify(original.team ?? null)) change.team = team;
    if (draft.title.trim() !== original.title) change.title = draft.title.trim();
    if (draft.comment !== original.comment) change.comment = draft.comment;
    if (url !== original.url) change.url = url;
    if (!Object.keys(change).length) {
      returnToSummary();
      return;
    }
    writeInFlight.current = true;
    setSaving(true);
    drawer?.onSavingChange?.(true);
    setError("");
    try {
      const result = await saveOwnedPostForEditing(postId, change);
      if (typeof result !== "string") {
        if (!drawer?.onSaved) {
          window.location.reload();
          return;
        }
        // A concurrent logout must not make this editor available again.
        setLoadResult((current) => current && editablePostFields(result.post));
        setNotice("変更を保存しました。");
        returnToSummary();
        drawer.onSaved(result.post);
      } else {
        setError(SAVE_MESSAGES[result]);
        setBlocked(["unconfirmed", "relogin", "not-found"].includes(result));
      }
    } finally {
      writeInFlight.current = false;
      setSaving(false);
      drawer?.onSavingChange?.(false);
    }
  }

  return (
    <section className="grid min-w-0 gap-3">
      {!draft ? (
        <>
          {notice && <p role="status">{notice}</p>}
          <div className={drawer ? "flex justify-end pt-1" : undefined}>
            <button
              ref={launch}
              type="button"
              className={drawer ? "action-link min-h-11" : "action-link"}
              onClick={() => {
                setNotice("");
                setDraft({
                  ...original,
                  teamName: original.team?.name ?? "",
                  teamMembers: original.team?.members.join("\n") ?? "",
                });
              }}
            >
              作品を編集
            </button>
          </div>
        </>
      ) : (
        <form className="grid min-w-0 gap-3" onSubmit={save}>
          <fieldset className="grid min-w-0 gap-3" disabled={saving}>
            <legend className="font-semibold">作品を編集</legend>
            <label className="grid min-w-0 gap-1">
              タイトル
              <input
                className="min-w-0 w-full rounded border border-orbit bg-abyss-plate p-2 text-base"
                autoFocus
                required
                maxLength={100}
                value={draft.title}
                onChange={(event) => setDraft({ ...draft, title: event.target.value })}
              />
            </label>
            <label className="grid min-w-0 gap-1">
              紹介文
              <textarea
                className="min-w-0 w-full rounded border border-orbit bg-abyss-plate p-2 text-base"
                rows={4}
                maxLength={500}
                value={draft.comment}
                onChange={(event) => setDraft({ ...draft, comment: event.target.value })}
              />
            </label>
            <label className="grid min-w-0 gap-1">
              作品URL
              <input
                className="min-w-0 w-full rounded border border-orbit bg-abyss-plate p-2 text-base"
                type="url"
                required
                value={draft.url}
                onChange={(event) => setDraft({ ...draft, url: event.target.value })}
              />
            </label>
            <div className="grid min-w-0 gap-2">
              <label className="grid min-w-0 gap-1">
                チーム名（任意）
                <input
                  className="min-w-0 w-full rounded border border-orbit bg-abyss-plate p-2 text-base"
                  maxLength={TEAM_NAME_MAX_LENGTH}
                  value={draft.teamName}
                  onChange={(event) => setDraft({ ...draft, teamName: event.target.value })}
                />
              </label>
              <label className="grid min-w-0 gap-1">
                メンバーの表示名（任意）
                <textarea
                  className="min-w-0 w-full rounded border border-orbit bg-abyss-plate p-2 text-base"
                  rows={3}
                  maxLength={1024}
                  value={draft.teamMembers}
                  onChange={(event) => setDraft({ ...draft, teamMembers: event.target.value })}
                />
                <span className="muted text-sm">
                  改行・読点・カンマで区切って、最大10人分。作品ページに公開してよい表示名だけ入力してください。
                </span>
              </label>
            </div>
            <div className="flex flex-wrap gap-2">
              <button className="action-link disabled:opacity-50" type="submit" disabled={blocked}>
                {saving ? "保存中…" : "保存"}
              </button>
              <button
                className="action-link"
                type="button"
                onClick={() => {
                  returnToSummary();
                  setError("");
                  if (blocked) {
                    setLoadResult(null);
                    setBlocked(false);
                    setLoadAttempt((n) => n + 1);
                  }
                }}
              >
                キャンセル
              </button>
            </div>
          </fieldset>
          {error && <p role="alert">{error}</p>}
        </form>
      )}
    </section>
  );
}
