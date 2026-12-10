import { Hono, type Context } from "hono";
import { AppError } from "../../../apps/backend/src/errors/app-error";
import { constantTimeEqual, pocAuthMiddleware, type PocAuthBindings } from "./auth";
import { listPostsOpt, withHyperdriveDbNoSchema } from "./poc-opt-hyperdrive";
import {
  GLOBAL_BROADCAST_HUB_NAME,
  REALTIME_WS_SUBPROTOCOL,
  type PostBroadcastHubBinding,
} from "./post-broadcast-hub";

export type RealtimePocBindings = PocAuthBindings &
  PostBroadcastHubBinding & {
    HYPERDRIVE?: Hyperdrive;
  };

export type WsAuthCheckResult =
  { ok: true } | { ok: false; status: 401 | 403 | 500; code: string; message: string };

/**
 * ブラウザ WebSocket が Sec-WebSocket-Protocol: "logeek-poc, <token>" で渡す
 * PoC 認証トークンを検証する。トークン値や生ヘッダは一切ログに出力しない。
 */
export const verifyWebSocketSubprotocolToken = (
  subprotocolHeader: string | undefined,
  configuredToken: string | undefined,
): WsAuthCheckResult => {
  const expected = configuredToken?.trim();
  if (!expected) {
    return {
      ok: false,
      status: 500,
      code: "CONFIG_ERROR",
      message: "POC_API_TOKEN が設定されていません",
    };
  }

  if (!subprotocolHeader) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      message: "WebSocket 認証サブプロトコルが必要です",
    };
  }

  const protocols = subprotocolHeader
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  if (!protocols.includes(REALTIME_WS_SUBPROTOCOL)) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      message: "対応する WebSocket サブプロトコルが指定されていません",
    };
  }

  const candidateTokens = protocols.filter((part) => part !== REALTIME_WS_SUBPROTOCOL);
  if (candidateTokens.length === 0) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      message: "WebSocket 認証トークンが必要です",
    };
  }

  const matched = candidateTokens.some((candidate) => constantTimeEqual(candidate, expected));
  if (!matched) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN",
      message: "WebSocket 認証に失敗しました",
    };
  }

  return { ok: true };
};

const DEMO_HTML = `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>LoGeek PoC-3: Durable Objects WebSocket Hibernation</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 960px; margin: 20px auto; padding: 0 16px; line-height: 1.5; color: #1f2937; }
    h1 { font-size: 1.25rem; margin-bottom: 8px; }
    .panel { border: 1px solid #d1d5db; border-radius: 8px; padding: 12px 16px; margin-bottom: 14px; background: #fff; }
    .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 8px; }
    input[type="password"] { padding: 6px 10px; width: 320px; border: 1px solid #9ca3af; border-radius: 4px; }
    button { padding: 6px 12px; border: 1px solid #4b5563; border-radius: 4px; background: #f9fafb; cursor: pointer; }
    button:hover { background: #e5e7eb; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.85rem; font-weight: 600; }
    .ok { background: #dcfce7; color: #166534; }
    .ng { background: #fee2e2; color: #991b1b; }
    .info { background: #dbeafe; color: #1e40af; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 8px; font-size: 0.9rem; }
    table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
    th, td { border-bottom: 1px solid #e5e7eb; text-align: left; padding: 6px 8px; vertical-align: top; }
    #log { max-height: 220px; overflow-y: auto; font-family: ui-monospace, SFMono-Regular, monospace; font-size: 0.82rem; background: #111827; color: #e5e7eb; padding: 10px; border-radius: 6px; white-space: pre-wrap; }
  </style>
</head>
<body>
  <h1>LoGeek PoC-3: Durable Objects WebSocket Hibernation 検証クライアント</h1>

  <div class="panel">
    <div class="row">
      <label for="token">POC_API_TOKEN:</label>
      <input id="token" type="password" autocomplete="off" placeholder="POC_API_TOKEN を入力（URL には送信されません）" />
      <button id="connectBtn" type="button">接続 / 再接続</button>
      <button id="disconnectBtn" type="button">切断</button>
      <button id="pingBtn" type="button">手動 Ping（エッジ応答確認）</button>
      <button id="refreshBtn" type="button">最新一覧を取得</button>
    </div>
    <div class="grid">
      <div>状態: <span id="statusBadge" class="badge ng">DISCONNECTED</span></div>
      <div>連続接続時間: <strong id="uptime">00:00</strong></div>
      <div>connectionId: <code id="connId">-</code></div>
      <div>接続時 DO Instance: <code id="initialDo">-</code></div>
      <div>最新イベント DO Instance: <code id="latestDo">-</code></div>
      <div>Hibernation 観測: <span id="hibernationBadge" class="badge info">未確認</span></div>
      <div>再接続回数: <strong id="reconnectCount">0</strong></div>
      <div>重複表示防止数: <strong id="dedupCount">0</strong></div>
    </div>
  </div>

  <div class="panel">
    <strong>作品一覧（ユニーク ID 管理: <span id="postCount">0</span> 件）</strong>
    <table>
      <thead>
        <tr><th>タイトル</th><th>ステータス</th><th>タグ</th><th>公開鍵数 / 非公開チェック</th><th>作成日時</th></tr>
      </thead>
      <tbody id="postsBody"></tbody>
    </table>
  </div>

  <div class="panel">
    <strong>受信イベントログ</strong>
    <div id="log"></div>
  </div>

  <script>
    (() => {
      const SUBPROTOCOL = "${REALTIME_WS_SUBPROTOCOL}";
      const SESSION_KEY = "logeek_poc3_token";

      const tokenInput = document.getElementById("token");
      const connectBtn = document.getElementById("connectBtn");
      const disconnectBtn = document.getElementById("disconnectBtn");
      const pingBtn = document.getElementById("pingBtn");
      const refreshBtn = document.getElementById("refreshBtn");
      const statusBadge = document.getElementById("statusBadge");
      const uptimeEl = document.getElementById("uptime");
      const connIdEl = document.getElementById("connId");
      const initialDoEl = document.getElementById("initialDo");
      const latestDoEl = document.getElementById("latestDo");
      const hibernationBadge = document.getElementById("hibernationBadge");
      const reconnectCountEl = document.getElementById("reconnectCount");
      const dedupCountEl = document.getElementById("dedupCount");
      const postCountEl = document.getElementById("postCount");
      const postsBody = document.getElementById("postsBody");
      const logEl = document.getElementById("log");

      let ws = null;
      let connectedAtMs = null;
      let uptimeTimer = null;
      let hasConnectedOnce = false;
      let reconnectCount = 0;
      let dedupCount = 0;
      let initialDoInstanceId = null;

      // 作品は post.id キーの Map で一元管理し、一覧取得と WS イベントの重複表示を構造的に防止する
      const postsById = new Map();
      let snapshotFetchSeq = 0;
      let isFetchingSnapshot = false;
      let pendingWsPostsDuringFetch = new Map();

      const saved = sessionStorage.getItem(SESSION_KEY);
      if (saved) tokenInput.value = saved;

      const appendLog = (message) => {
        const ts = new Date().toLocaleTimeString("ja-JP", { hour12: false });
        logEl.textContent += "[" + ts + "] " + message + "\\n";
        logEl.scrollTop = logEl.scrollHeight;
      };

      const setStatus = (connected) => {
        statusBadge.textContent = connected ? "CONNECTED" : "DISCONNECTED";
        statusBadge.className = "badge " + (connected ? "ok" : "ng");
      };

      const formatDuration = (ms) => {
        const totalSec = Math.max(0, Math.floor(ms / 1000));
        const min = String(Math.floor(totalSec / 60)).padStart(2, "0");
        const sec = String(totalSec % 60).padStart(2, "0");
        return min + ":" + sec;
      };

      const stopUptime = () => {
        if (uptimeTimer !== null) {
          clearInterval(uptimeTimer);
          uptimeTimer = null;
        }
      };

      const startUptime = () => {
        stopUptime();
        connectedAtMs = Date.now();
        uptimeEl.textContent = "00:00";
        uptimeTimer = setInterval(() => {
          if (connectedAtMs !== null) {
            uptimeEl.textContent = formatDuration(Date.now() - connectedAtMs);
          }
        }, 1000);
      };

      const renderPosts = () => {
        const sorted = Array.from(postsById.values()).sort((a, b) =>
          String(b.createdAt).localeCompare(String(a.createdAt))
        );
        postCountEl.textContent = String(sorted.length);
        dedupCountEl.textContent = String(dedupCount);
        postsBody.textContent = "";

        for (const post of sorted) {
          const tr = document.createElement("tr");

          const titleTd = document.createElement("td");
          const link = document.createElement("a");
          link.href = post.url;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.textContent = post.title;
          titleTd.appendChild(link);

          const statusTd = document.createElement("td");
          statusTd.textContent = post.status;

          const tagsTd = document.createElement("td");
          tagsTd.textContent = Array.isArray(post.tags) ? post.tags.join(", ") : "";

          const privTd = document.createElement("td");
          const keys = Object.keys(post);
          const hasPrivate = Object.prototype.hasOwnProperty.call(post, "authorDiscordId");
          privTd.textContent = hasPrivate
            ? "NG: authorDiscordId 混入"
            : "OK (" + keys.length + " keys / 非公開なし)";

          const createdTd = document.createElement("td");
          createdTd.textContent = post.createdAt;

          tr.append(titleTd, statusTd, tagsTd, privTd, createdTd);
          postsBody.appendChild(tr);
        }
      };

      const upsertPostFromEvent = (post) => {
        if (postsById.has(post.id)) {
          dedupCount += 1;
        }
        postsById.set(post.id, post);
        if (isFetchingSnapshot) {
          pendingWsPostsDuringFetch.set(post.id, post);
        }
        renderPosts();
      };

      const fetchLatestPosts = async (reason) => {
        const token = tokenInput.value.trim();
        if (!token) {
          appendLog("一覧取得スキップ: POC_API_TOKEN を入力してください");
          return;
        }
        const seq = ++snapshotFetchSeq;
        isFetchingSnapshot = true;
        pendingWsPostsDuringFetch = new Map();
        try {
          const res = await fetch("/poc/realtime/posts", {
            method: "GET",
            headers: { "X-Poc-Token": token },
            cache: "no-store",
          });
          if (!res.ok) {
            appendLog("一覧取得エラー (" + reason + "): HTTP " + res.status);
            return;
          }
          const data = await res.json();
          if (seq !== snapshotFetchSeq) return;

          const fetched = Array.isArray(data.posts) ? data.posts : [];
          const nextMap = new Map();
          for (const post of fetched) {
            if (postsById.has(post.id)) {
              dedupCount += 1;
            }
            nextMap.set(post.id, post);
          }
          // スナップショット取得と同時到着した WS イベントも取りこぼさず重複排除してマージ
          for (const [id, post] of pendingWsPostsDuringFetch.entries()) {
            if (nextMap.has(id)) {
              dedupCount += 1;
            }
            nextMap.set(id, post);
          }

          postsById.clear();
          for (const [id, post] of nextMap.entries()) {
            postsById.set(id, post);
          }
          renderPosts();
          appendLog("最新一覧を同期 (" + reason + "): " + postsById.size + " 件（重複防止累計: " + dedupCount + "）");
        } catch {
          appendLog("一覧取得エラー (" + reason + "): ネットワークエラー");
        } finally {
          if (seq === snapshotFetchSeq) {
            isFetchingSnapshot = false;
            pendingWsPostsDuringFetch = new Map();
          }
        }
      };

      const connect = () => {
        const token = tokenInput.value.trim();
        if (!token) {
          appendLog("接続失敗: POC_API_TOKEN を入力してください");
          return;
        }
        sessionStorage.setItem(SESSION_KEY, token);

        if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
          ws.close(1000, "Manual reconnect");
        }

        const wsProto = location.protocol === "https:" ? "wss:" : "ws:";
        const wsUrl = wsProto + "//" + location.host + "/poc/realtime/ws";
        appendLog("WebSocket 接続開始...");

        const socket = new WebSocket(wsUrl, [SUBPROTOCOL, token]);
        ws = socket;

        socket.addEventListener("open", () => {
          if (ws !== socket) return;
          if (hasConnectedOnce) {
            reconnectCount += 1;
            reconnectCountEl.textContent = String(reconnectCount);
          }
          hasConnectedOnce = true;
          setStatus(true);
          startUptime();
          appendLog("WebSocket 接続確立 (protocol=" + socket.protocol + ")");
          void fetchLatestPosts(reconnectCount > 0 ? "再接続同期" : "初回接続同期");
        });

        socket.addEventListener("message", (event) => {
          if (ws !== socket) return;
          if (event.data === "pong") {
            appendLog("受信: pong（エッジ自動応答 / DO 非起動）");
            return;
          }
          try {
            const payload = JSON.parse(String(event.data));
            if (payload.type === "connected") {
              connIdEl.textContent = payload.connectionId || "-";
              initialDoInstanceId = payload.meta ? payload.meta.doInstanceId : null;
              initialDoEl.textContent = payload.meta
                ? payload.meta.doInstanceId + " (" + payload.meta.doBootedAt + ")"
                : "-";
              latestDoEl.textContent = initialDoEl.textContent;
              hibernationBadge.textContent = "待機中（DO 切替を監視）";
              hibernationBadge.className = "badge info";
              appendLog(
                "接続確認: connId=" + payload.connectionId +
                ", clients=" + payload.connectedClients +
                ", doInstance=" + (payload.meta ? payload.meta.doInstanceId : "-")
              );
              return;
            }

            if (payload.type === "post.created" && payload.post) {
              const evtDoId = payload.meta ? payload.meta.doInstanceId : null;
              latestDoEl.textContent = payload.meta
                ? payload.meta.doInstanceId + " (" + payload.meta.doBootedAt + ")"
                : "-";

              if (initialDoInstanceId && evtDoId && evtDoId !== initialDoInstanceId) {
                hibernationBadge.textContent = "確認済み（" + initialDoInstanceId + " → " + evtDoId + "）";
                hibernationBadge.className = "badge ok";
              }

              const hasPrivate = Object.prototype.hasOwnProperty.call(payload.post, "authorDiscordId");
              upsertPostFromEvent(payload.post);
              appendLog(
                "イベント受信 [post.created]: id=" + payload.post.id +
                ", title=" + payload.post.title +
                ", doInstance=" + (evtDoId || "-") +
                ", privateLeaked=" + String(hasPrivate)
              );
              return;
            }
          } catch {
            appendLog("受信: 非 JSON メッセージ");
          }
        });

        socket.addEventListener("close", (event) => {
          if (ws !== socket) return;
          setStatus(false);
          stopUptime();
          appendLog("WebSocket 切断: code=" + event.code + ", clean=" + String(event.wasClean));
        });

        socket.addEventListener("error", () => {
          if (ws !== socket) return;
          appendLog("WebSocket エラー（認証トークン不一致または通信異常）");
        });
      };

      connectBtn.addEventListener("click", connect);
      disconnectBtn.addEventListener("click", () => {
        if (ws) {
          ws.close(1000, "Manual disconnect");
          appendLog("手動切断を実行しました");
        }
      });
      pingBtn.addEventListener("click", () => {
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          appendLog("Ping 送信不可: 未接続です");
          return;
        }
        ws.send("ping");
        appendLog("送信: ping");
      });
      refreshBtn.addEventListener("click", () => {
        void fetchLatestPosts("手動更新");
      });
    })();
  </script>
</body>
</html>`;

const requireHyperdriveUrl = (c: Context<{ Bindings: RealtimePocBindings }>): string => {
  const url = c.env.HYPERDRIVE?.connectionString?.trim();
  if (!url) {
    throw new AppError({
      statusCode: 500,
      code: "INTERNAL_SERVER_ERROR",
      message: "HYPERDRIVE バインディングが設定されていません",
    });
  }
  return url;
};

export const createRealtimePocRoutes = (): Hono<{ Bindings: RealtimePocBindings }> => {
  const routes = new Hono<{ Bindings: RealtimePocBindings }>();

  // 最小テスト用 HTML（同一オリジン配信・トークン埋め込みなし）
  routes.get("/demo", (c) => {
    c.header("Cache-Control", "no-store");
    return c.html(DEMO_HTML, 200);
  });

  // 初回・再接続時の最新作品一覧取得（POC_API_TOKEN 認証必須・公開 9 フィールドのみ）
  routes.get("/posts", pocAuthMiddleware, async (c) => {
    const url = requireHyperdriveUrl(c);
    const { value, durationMs, connectionClosed } = await withHyperdriveDbNoSchema(url, (db) =>
      listPostsOpt(db),
    );
    c.header("Cache-Control", "no-store");
    c.header("X-Poc-Duration-Ms", String(durationMs));
    c.header("X-Poc-Connection-Closed", String(connectionClosed));
    return c.json(value, 200);
  });

  // Durable Object WebSocket Hibernation 接続エンドポイント
  routes.get("/ws", async (c) => {
    const authResult = verifyWebSocketSubprotocolToken(
      c.req.header("sec-websocket-protocol"),
      c.env.POC_API_TOKEN,
    );
    if (!authResult.ok) {
      return c.json(
        {
          error: {
            code: authResult.code,
            message: authResult.message,
          },
        },
        authResult.status,
      );
    }

    if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
      return c.json(
        {
          error: {
            code: "UPGRADE_REQUIRED",
            message: "WebSocket アップグレードヘッダが必要です",
          },
        },
        426,
      );
    }

    const hubNamespace = c.env.POST_BROADCAST_HUB;
    if (!hubNamespace) {
      return c.json(
        {
          error: {
            code: "CONFIG_ERROR",
            message: "POST_BROADCAST_HUB バインディングが設定されていません",
          },
        },
        500,
      );
    }

    // 認証トークンを含まないサニタイズ済みヘッダで Durable Object へアップグレード委譲する
    const sanitizedHeaders = new Headers(c.req.raw.headers);
    sanitizedHeaders.set("Sec-WebSocket-Protocol", REALTIME_WS_SUBPROTOCOL);
    const sanitizedRequest = new Request(c.req.raw.url, {
      method: c.req.raw.method,
      headers: sanitizedHeaders,
    });

    const stub = hubNamespace.get(hubNamespace.idFromName(GLOBAL_BROADCAST_HUB_NAME));
    return stub.fetch(sanitizedRequest);
  });

  return routes;
};
