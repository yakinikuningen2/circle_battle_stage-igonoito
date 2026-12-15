import type { ConnectionStatus } from "@/lib/post-events";

const STATUS_LABELS: Record<ConnectionStatus, string> = {
  connecting: "リアルタイム接続中...",
  connected: "自動更新: 接続中",
  reconnecting: "切断されました・再接続中...",
  disconnected: "自動更新: 切断",
};

export function LiveUpdateStatus({ status }: { status: ConnectionStatus }) {
  return (
    <span
      className={`live-status live-status-${status}`}
      data-connection-status={status}
      role="status"
      aria-live="polite"
    >
      <span className="live-status-dot" aria-hidden="true" />
      <span>{STATUS_LABELS[status]}</span>
    </span>
  );
}
