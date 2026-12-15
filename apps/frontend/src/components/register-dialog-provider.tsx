"use client";

import { createContext, useCallback, useContext, useRef, type ReactNode } from "react";

interface RegisterDialogContextValue {
  openRegisterDialog: () => void;
}

const RegisterDialogContext = createContext<RegisterDialogContextValue>({
  openRegisterDialog: () => {},
});

export function useRegisterDialog() {
  return useContext(RegisterDialogContext);
}

export function RegisterDialogProvider({ children }: { children: ReactNode }) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  const openRegisterDialog = useCallback(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
    }
  }, []);

  const closeDialog = useCallback(() => {
    dialogRef.current?.close();
  }, []);

  return (
    <RegisterDialogContext.Provider value={{ openRegisterDialog }}>
      {children}
      <dialog
        ref={dialogRef}
        className="dialog"
        aria-labelledby="register-dialog-title"
        onClick={(event) => {
          if (event.target === event.currentTarget) {
            closeDialog();
          }
        }}
      >
        <div className="dialogtop">
          <h2 id="register-dialog-title">作品の登録方法</h2>
          <button type="button" className="close" aria-label="閉じる" onClick={closeDialog}>
            ×
          </button>
        </div>
        <p>サークルメンバーは、Discordの登録が許可されたチャンネルから作品を登録できます。</p>
        <ol className="dialog-steps">
          <li>
            登録用チャンネルで <code>/register</code> を実行します。
          </li>
          <li>フォームにタイトルと作品URLを入力します。コメントとタグは任意です。</li>
          <li>公開ステータスを選んで送信します。未選択の場合は「開発中」になります。</li>
        </ol>
        <p className="muted">
          接続中は作品一覧が自動更新されます。反映されない場合はページを再読み込みしてください。
        </p>
      </dialog>
    </RegisterDialogContext.Provider>
  );
}
