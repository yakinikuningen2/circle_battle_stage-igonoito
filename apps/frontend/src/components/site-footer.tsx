"use client";

import { useRegisterDialog } from "@/components/register-dialog-provider";

export function SiteFooter() {
  const { openRegisterDialog } = useRegisterDialog();

  return (
    <footer className="bottom">
      <span>LoGeek Gallery</span>
      <button type="button" onClick={openRegisterDialog}>
        作品の登録方法
      </button>
    </footer>
  );
}
