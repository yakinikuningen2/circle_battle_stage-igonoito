"use client";
import { useState } from "react";
export function ShareButton() {
  const [message, setMessage] = useState("");
  return (
    <>
      <button
        type="button"
        className="share-button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(window.location.href);
            setMessage("URLをコピーしました");
          } catch {
            setMessage("コピーできませんでした。アドレスバーからコピーしてください。");
          }
        }}
      >
        URLをコピー
      </button>
      <span role="status">{message}</span>
    </>
  );
}
