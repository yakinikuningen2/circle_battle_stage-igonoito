import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LiveUpdateStatus } from "./live-update-status";

describe("LiveUpdateStatus", () => {
  it.each([
    ["connecting", "リアルタイム接続中..."],
    ["connected", "自動更新: 接続中"],
    ["reconnecting", "切断されました・再接続中..."],
    ["disconnected", "自動更新: 切断"],
  ] as const)("renders accessible label for %s status", (status, expectedText) => {
    const html = renderToStaticMarkup(<LiveUpdateStatus status={status} />);
    expect(html).toContain(`data-connection-status="${status}"`);
    expect(html).toContain('role="status"');
    expect(html).toContain(expectedText);
  });
});
