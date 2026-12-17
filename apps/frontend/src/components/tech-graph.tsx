"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKey,
  type PointerEvent as ReactPointer,
} from "react";
import {
  GRAPH_TOTAL_POST_LIMIT,
  graphResponseSchema,
  type GraphPost,
  type PostResponse,
} from "@logeek/shared";
import { PostEvents } from "@/lib/post-events";
import {
  atlasCaption,
  atlasLayout,
  buildTechGraph,
  normalizeTechGraphText,
  TECH_GROUPS,
  type TechGraphNode,
  type TechKind,
} from "@/lib/tech-graph-model";
import "./tech-graph.css";

const viewportQuery = "(max-width: 680px)";
const portraitQuery = "(max-width: 680px) and (orientation: portrait)";
const groups = Object.keys(TECH_GROUPS) as TechKind[];
const initialCamera = { x: 0, y: 0, k: 1 };
const atlasStars = (() => {
  let seed = 123123;
  const next = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  return Array.from({ length: 90 }, () => [next(), next(), next()] as const);
})();

type Drag = { id: number; x: number; y: number; clientX: number; clientY: number; tap: boolean };
type Atlas = ReturnType<typeof atlasLayout>;
type Box = { l: number; t: number; r: number; b: number };

const adaptSnapshot = (row: GraphPost): PostResponse => ({
  ...row,
  comment: "",
  ogpImageUrl: null,
});

async function readGraphPosts(signal?: AbortSignal): Promise<PostResponse[]> {
  const response = await fetch("/api/graph", { signal, cache: "no-store" });
  if (!response.ok) throw new Error("Graph unavailable");
  const payload: unknown = await response.json();
  return graphResponseSchema.parse(payload).posts.map(adaptSnapshot);
}

function labelForNode(node: TechGraphNode) {
  return (node.kind === "work" ? "作品 " : "タグ ") + node.label;
}

function fitPhoneLabels(
  svg: SVGSVGElement,
  zoom: HTMLDivElement | null,
  layout: Atlas,
  nodes: readonly TechGraphNode[],
  refs: ReadonlyMap<string, SVGGElement>,
  selection: string,
) {
  const { w, h, primary } = layout;
  const fit = Math.min(svg.clientWidth / w, svg.clientHeight / h);
  if (fit <= 0) return;
  svg.style.setProperty("--atlas-label-fit", String(1 / fit));
  const view = svg.getBoundingClientRect();
  const offsetX = view.left + (view.width - w * fit) / 2,
    offsetY = view.top + (view.height - h * fit) / 2;
  const rect = (l: number, t: number, width: number, height: number): Box => ({
    l,
    t,
    r: l + width,
    b: t + height,
  });
  const overlaps = (a: Box, b: Box) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
  const points = nodes.flatMap((n) => {
    const at = layout.coordinates.get(n.id),
      el = refs.get(n.id);
    return at && el ? [{ n, el, x: at[0] * fit, y: at[1] * fit }] : [];
  });
  const used = points.map(({ x, y }) => rect(x - 8, y - 8, 16, 16));
  if (zoom) {
    const r = zoom.getBoundingClientRect();
    used.push(rect(r.left - offsetX - 3, r.top - offsetY - 3, r.width + 6, r.height + 6));
  }
  const priority = (n: TechGraphNode) =>
    n.id === selection
      ? 1000
      : n.id === primary
        ? 100
        : n.kind === "work"
          ? 0
          : n.uniqueWorks.length;
  points.sort((a, b) => priority(b.n) - priority(a.n));
  for (const { n, el, x, y } of points) {
    const label = el.querySelector<SVGTextElement>(".label");
    const pad = el.querySelector<SVGRectElement>(".atlas-caption-hit");
    const dot = el.querySelector<SVGCircleElement>(".atlas-touch");
    if (!label || !pad || !dot) continue;
    let nearest = 24;
    for (const p of points)
      if (p.n.id !== n.id) nearest = Math.min(nearest, Math.hypot(p.x - x, p.y - y));
    dot.setAttribute("r", String(Math.max(3, Math.min(12, nearest - 1)) / fit));
    if (layout.crowded && priority(n) < 100 && !el.classList.contains("is-hot")) {
      label.setAttribute("data-tucked", "");
      pad.setAttribute("data-tucked", "");
      continue;
    }

    const side = x < (w * fit) / 2 ? -1 : 1;
    const preferred = n.kind === "work" ? [side * 13, 0] : n.id === primary ? [0, 19] : [0, -17];
    const options: (readonly [number, number, boolean?])[] = [
      [preferred[0] ?? 0, preferred[1] ?? 0],
      [0, -17],
      [0, 17],
      [13, 0],
      [-13, 0],
      [13, -13],
      [-13, -13],
      [13, 13],
      [-13, 13],
      [0, -25],
      [0, 25],
      [18, -20],
      [-18, -20],
      [18, 20],
      [-18, 20],
      [0, -31],
      [0, 31],
      [12, -20, true],
      [-12, -20, true],
      [12, 20, true],
      [-12, 20, true],
      [12, -27, true],
      [-12, -27, true],
      [12, 27, true],
      [-12, 27, true],
    ];
    if (n.id === primary || n.id === selection) {
      for (const dy of [15, -15, 19, -19, 23, -23, 27, -27, 32, -32])
        for (const dx of [6, -6, 9, -9, 15, -15, 21, -21]) options.push([dx, dy, true]);
    }
    const full = atlasCaption(n, layout.crowded, true).label;
    const texts = [...full].length > 8 ? [full, [...full].slice(0, 7).join("") + "…"] : [full];
    let found = false;
    for (const text of texts) {
      label.textContent = text;
      const bounds = label.getBBox(),
        width = bounds.width * fit + 4,
        height = Math.max(15, bounds.height * fit + 3);
      const shift = (bounds.y + bounds.height / 2 - Number(label.getAttribute("y"))) * fit;
      for (const [dx, dy, center] of options) {
        const align = center || dx === 0 ? "middle" : dx < 0 ? "end" : "start";
        const left = x + dx - (align === "middle" ? width / 2 : align === "end" ? width - 2 : 2);
        const candidate = rect(left, y + dy + shift - height / 2, width, height);
        if (
          candidate.l < 3 ||
          candidate.r > w * fit - 3 ||
          candidate.t < 1 ||
          candidate.b > h * fit - 1 ||
          used.some((b) => overlaps(candidate, b))
        )
          continue;
        label.setAttribute("x", String(dx / fit));
        label.setAttribute("y", String(dy / fit));
        label.setAttribute("text-anchor", align);
        for (const [key, val] of Object.entries({
          x: (left - x) / fit,
          y: (candidate.t - y) / fit,
          width: width / fit,
          height: height / fit,
        }))
          pad.setAttribute(key, String(val));
        used.push(candidate);
        found = true;
        break;
      }
      if (found) break;
    }
    label.toggleAttribute("data-tucked", !found);
    pad.toggleAttribute("data-tucked", !found);
  }
}

export function TechGraph({ initialPosts }: { initialPosts: GraphPost[] | null }) {
  const [posts, setPosts] = useState(initialPosts ?? []);
  const [failed, setFailed] = useState(initialPosts === null);
  const [loading, setLoading] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const [portrait, setPortrait] = useState(false);
  const [active, setActive] = useState(() => new Set(groups));
  const [search, setSearch] = useState("");
  const [chosen, setChosen] = useState("");
  const [camera, setCamera] = useState(initialCamera);
  const [grabbing, setGrabbing] = useState(false);
  const svg = useRef<SVGSVGElement>(null),
    zoom = useRef<HTMLDivElement>(null);
  const svgNodes = useRef(new Map<string, SVGGElement>());
  const panelTitle = useRef<HTMLHeadingElement>(null),
    searchBox = useRef<HTMLInputElement>(null);
  const focusAfterChoice = useRef(false),
    focusedGraph = useRef("");
  const drag = useRef<Drag | null>(null);
  const stream = useRef<PostEvents | null>(null);
  const [recent, setRecent] = useState(() => new Set<string>());

  const model = useMemo(() => buildTechGraph(posts), [posts]);
  const layout = useMemo(() => atlasLayout(model), [model]);
  const visible = useMemo(
    () => [...model.works, ...model.tags.filter((n) => active.has(n.kind))],
    [model, active],
  );
  const selected = visible.find((n) => n.id === chosen);
  const query = normalizeTechGraphText(search);
  const matched = useMemo(
    () =>
      new Set(
        visible
          .filter((n) => !query || normalizeTechGraphText(n.label).includes(query))
          .map((n) => n.id),
      ),
    [visible, query],
  );
  const highlighted = useMemo(() => {
    if (selected) return new Set([selected.id, ...selected.related]);
    const matches = new Set(matched);
    if (query)
      for (const id of matched)
        for (const rel of model.byId.get(id)?.related ?? []) matches.add(rel);
    return matches;
  }, [selected, matched, query, model]);
  const focused = Boolean(selected || query);
  const edges = model.edges.filter((e) => active.has(e.kind));
  const popular = model.tags.filter((n) => active.has(n.kind)).slice(0, 8);
  const related = selected
    ? (selected.kind === "work" ? selected.related : selected.uniqueWorks).flatMap((id) => {
        const n = model.byId.get(id);
        return n && (n.kind === "work" || active.has(n.kind)) ? [n] : [];
      })
    : popular;

  useEffect(() => {
    const small = window.matchMedia(viewportQuery),
      vertical = window.matchMedia(portraitQuery);
    const update = () => {
      setNarrow(small.matches);
      setPortrait(vertical.matches);
    };
    update();
    small.addEventListener("change", update);
    vertical.addEventListener("change", update);
    const multi = (event: PointerEvent) => {
      if (drag.current && event.pointerType === "touch" && event.pointerId !== drag.current.id)
        drag.current.tap = false;
    };
    window.addEventListener("pointerdown", multi, true);
    return () => {
      small.removeEventListener("change", update);
      vertical.removeEventListener("change", update);
      window.removeEventListener("pointerdown", multi, true);
    };
  }, []);

  useEffect(() => {
    let pulseTimer: ReturnType<typeof setTimeout> | undefined;
    const client = new PostEvents(
      (state) => {
        if (state.status === "success") {
          setPosts(state.posts);
          setFailed(false);
        } else if (state.status === "error") setFailed(true);
      },
      undefined,
      undefined,
      {
        readSnapshot: readGraphPosts,
        initialPosts: initialPosts?.map(adaptSnapshot),
        sampleSize: GRAPH_TOTAL_POST_LIMIT,
        onPostChange: (id) => {
          setRecent((old) => new Set([...old, "work:" + id]));
          clearTimeout(pulseTimer);
          pulseTimer = setTimeout(() => setRecent(new Set()), 1600);
        },
      },
    );
    stream.current = client;
    client.start();
    return () => {
      stream.current = null;
      client.stop();
      clearTimeout(pulseTimer);
    };
  }, [initialPosts]);

  const placeLabels = useCallback(() => {
    if (narrow && svg.current)
      fitPhoneLabels(
        svg.current,
        zoom.current,
        layout,
        visible,
        svgNodes.current,
        selected?.id ?? "",
      );
  }, [narrow, layout, visible, selected]);
  useLayoutEffect(() => {
    const element = svg.current;
    if (!narrow || !element) return;
    placeLabels();
    const observer = new ResizeObserver(placeLabels);
    observer.observe(element);
    return () => observer.disconnect();
  }, [narrow, placeLabels, search]);
  useEffect(() => {
    if (focusAfterChoice.current) {
      panelTitle.current?.focus({ preventScroll: true });
      focusAfterChoice.current = false;
    }
  }, [chosen]);

  function point(x: number, y: number) {
    const inverse = svg.current?.getScreenCTM()?.inverse();
    return inverse ? new DOMPoint(x, y).matrixTransform(inverse) : new DOMPoint();
  }
  const changeZoom = useCallback(
    (ratio: number, x = layout.w / 2, y = layout.h / 2) => {
      setCamera((previous) => {
        const k = Math.max(0.58, Math.min(3.5, previous.k * ratio)),
          r = k / previous.k;
        return { x: x - (x - previous.x) * r, y: y - (y - previous.y) * r, k };
      });
    },
    [layout.w, layout.h],
  );
  useEffect(() => {
    const element = svg.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      if (drag.current) drag.current.tap = false;
      const p = point(event.clientX, event.clientY);
      changeZoom(event.deltaY < 0 ? 1.13 : 1 / 1.13, p.x, p.y);
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [changeZoom]);

  function select(id: string, origin: "graph" | "panel" | "search") {
    if (origin === "graph") focusedGraph.current = id;
    if (origin === "panel" && id !== selected?.id) focusAfterChoice.current = true;
    setChosen((current) => (current === id ? "" : id));
  }
  const clearSelection = useCallback(() => {
    setChosen("");
    setSearch("");
    if (focusedGraph.current)
      svgNodes.current.get(focusedGraph.current)?.focus({ preventScroll: true });
    else searchBox.current?.focus({ preventScroll: true });
    focusedGraph.current = "";
  }, []);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && (chosen || search)) clearSelection();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [chosen, search, clearSelection]);

  function start(event: ReactPointer<SVGSVGElement>) {
    if (
      event.button !== 0 ||
      !event.isPrimary ||
      drag.current ||
      !(event.target instanceof Element) ||
      event.target.closest(".node")
    )
      return;
    const p = point(event.clientX, event.clientY);
    drag.current = {
      id: event.pointerId,
      x: p.x - camera.x,
      y: p.y - camera.y,
      clientX: event.clientX,
      clientY: event.clientY,
      tap: true,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setGrabbing(true);
  }
  function move(event: ReactPointer<SVGSVGElement>) {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    if (
      current.tap &&
      Math.hypot(event.clientX - current.clientX, event.clientY - current.clientY) < 6
    )
      return;
    current.tap = false;
    const p = point(event.clientX, event.clientY);
    setCamera((previous) => ({ ...previous, x: p.x - current.x, y: p.y - current.y }));
  }
  function finish(event: ReactPointer<SVGSVGElement>) {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    drag.current = null;
    setGrabbing(false);
    if (
      event.type !== "pointerup" ||
      !current.tap ||
      !selected ||
      Math.hypot(event.clientX - current.clientX, event.clientY - current.clientY) >= 6
    )
      return;
    const hit = document.elementFromPoint(event.clientX, event.clientY);
    if (hit && event.currentTarget.contains(hit) && !hit.closest(".node")) {
      focusedGraph.current = "";
      setChosen("");
    }
  }
  function onSearchKey(event: ReactKey<HTMLInputElement>) {
    if (event.key !== "Enter" || !query) return;
    const first = visible.find((n) => matched.has(n.id));
    if (first) {
      event.preventDefault();
      select(first.id, "search");
      svgNodes.current.get(first.id)?.focus();
    }
  }

  async function retry() {
    const client = stream.current;
    if (!client) return;
    setLoading(true);
    try {
      await client.sync();
    } finally {
      if (stream.current === client) setLoading(false);
    }
  }

  const renderRelated = () => (
    <ul className="related">
      {related.map((node) => (
        <li key={node.id}>
          <button
            className="detail-tag"
            type="button"
            data-kind={node.kind}
            onClick={() => select(node.id, "panel")}
          >
            <span className="signal" aria-hidden="true" />
            <span>{node.label}</span>
            <span className="aux" aria-hidden="true">
              {node.kind === "work" || selected ? "↗" : node.uniqueWorks.length}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );

  return (
    <main className="tech-atlas" id="main-content">
      <div className="atlas-main">
        <h1 className="sr-only">技術マップ</h1>
        <div className="controls">
          <label className="search">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" aria-hidden="true">
              <circle cx="10.5" cy="10.5" r="5.5" stroke="currentColor" strokeWidth="1.7" />
              <path d="m15 15 4 4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
            </svg>
            <input
              ref={searchBox}
              type="search"
              maxLength={100}
              autoComplete="off"
              aria-label="作品名・技術タグを探す"
              placeholder="作品名・技術タグを探す"
              value={search}
              onKeyDown={onSearchKey}
              onChange={(e) => {
                setChosen("");
                setSearch(e.target.value);
              }}
            />
          </label>
          <div className="filters" aria-label="技術タグの表示">
            {groups
              .filter((kind) => model.tags.some((n) => n.kind === kind))
              .map((kind) => (
                <button
                  type="button"
                  key={kind}
                  data-kind={kind}
                  className="filter"
                  aria-pressed={active.has(kind)}
                  onClick={() => {
                    const next = new Set(active);
                    if (next.has(kind)) {
                      next.delete(kind);
                      if (selected?.kind === kind) setChosen("");
                    } else next.add(kind);
                    setActive(next);
                  }}
                >
                  <span className="signal" aria-hidden="true" />
                  <span>{TECH_GROUPS[kind]}</span>
                </button>
              ))}
          </div>
        </div>
        <div className="workspace">
          <section className="map-pane" aria-label="星図">
            <div className="viewport">
              <svg
                id="graph"
                ref={svg}
                data-desktop-fit={narrow || undefined}
                viewBox={`0 0 ${layout.w} ${layout.h}`}
                role="group"
                aria-label="作品と技術タグのグラフ"
                className={`graph${grabbing ? " is-grabbing" : ""}`}
                onPointerDown={start}
                onPointerMove={move}
                onPointerUp={finish}
                onPointerCancel={finish}
                onLostPointerCapture={finish}
              >
                <g id="camera" transform={`translate(${camera.x} ${camera.y}) scale(${camera.k})`}>
                  <g aria-hidden="true" className="atlas-guides">
                    {atlasStars.map(([x, y, r], i) => (
                      <circle
                        className="star-ambient"
                        key={i}
                        cx={42 + x * (layout.w - 84)}
                        cy={34 + y * (layout.h - 68)}
                        r={r * 1.05 + 0.24}
                        opacity={r * 0.36 + 0.08}
                      />
                    ))}
                    {[
                      [0.33, 0.37],
                      [0.39, 0.43],
                      [0.45, 0.49],
                    ].map(([rx, ry], i) => (
                      <ellipse
                        className="atlas-orbit"
                        key={i}
                        cx={layout.w * 0.51}
                        cy={layout.h * 0.47}
                        rx={layout.w * (rx ?? 0)}
                        ry={layout.h * (ry ?? 0)}
                        transform={`rotate(-9 ${layout.w * 0.51} ${layout.h * 0.47})`}
                        strokeDasharray={i === 1 ? "1 7" : undefined}
                      />
                    ))}
                    <path
                      className="atlas-orbit axis"
                      d={`M 44 ${layout.h * 0.47} H ${layout.w - 44} M ${layout.w * 0.51} 37 V ${layout.h - 37}`}
                    />
                    {!narrow && (
                      <text className="orbit-caption" x={44} y={layout.h - 28}>
                        LOG / 01
                      </text>
                    )}
                  </g>
                  <g id="links" aria-hidden="true">
                    {edges.map((e) => {
                      const a = layout.coordinates.get(e.work),
                        b = layout.coordinates.get(e.tag);
                      if (!a || !b) return null;
                      const [x1, y1] = a,
                        [x2, y2] = b,
                        dx = x2 - x1;
                      const state = selected
                        ? e.work === selected.id || e.tag === selected.id
                          ? " is-hot"
                          : " is-dim"
                        : "";
                      return (
                        <path
                          key={`${e.work}:${e.tag}`}
                          className={`link atlas-edge${state}`}
                          data-kind={e.kind}
                          d={`M ${x1} ${y1} C ${x1 + dx * 0.57} ${y1} ${x1 + dx * 0.45} ${y2} ${x2} ${y2}`}
                        />
                      );
                    })}
                  </g>
                  <g id="nodes">
                    {visible.map((node) => {
                      const coords = layout.coordinates.get(node.id);
                      if (!coords) return null;
                      const [x, y] = coords,
                        isWork = node.kind === "work",
                        primary = node.id === layout.primary;
                      const { label, badge, width } = atlasCaption(node, layout.crowded, narrow);
                      const dx =
                        isWork && !narrow && !layout.crowded ? (x < layout.w / 2 ? -12 : 12) : 0;
                      const dy = isWork && !narrow && !layout.crowded ? 0 : primary ? 24 : -14;
                      const hitWidth = Math.max(width + (isWork ? 7 : 10), primary ? 138 : 52);
                      const selectedNode = selected?.id === node.id,
                        hot = focused && highlighted.has(node.id);
                      const glow = isWork
                        ? undefined
                        : node.uniqueWorks.length >= 4
                          ? "high"
                          : node.uniqueWorks.length >= 2
                            ? "medium"
                            : "low";
                      return (
                        <g
                          key={node.id}
                          ref={(el) => {
                            if (el) svgNodes.current.set(node.id, el);
                            else svgNodes.current.delete(node.id);
                          }}
                          className={`node atlas-node${primary ? " primary" : ""}${layout.crowded ? " is-small" : ""}${recent.has(node.id) ? " is-recent" : ""}${selectedNode ? " is-selected" : ""}${hot ? " is-hot" : focused ? " is-dim" : ""}`}
                          data-kind={node.kind}
                          data-glow={glow}
                          transform={`translate(${x} ${y})`}
                          role="button"
                          tabIndex={0}
                          aria-label={labelForNode(node)}
                          aria-pressed={selectedNode}
                          onClick={() => select(node.id, "graph")}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              select(node.id, "graph");
                            }
                          }}
                        >
                          <title>{node.label}</title>
                          {narrow ? (
                            <>
                              <circle className="shape atlas-touch" r={36} />
                              <rect className="shape atlas-caption-hit" rx={2} />
                            </>
                          ) : (
                            <rect
                              className="shape"
                              x={dx < 0 ? -hitWidth + 9 : dx > 0 ? -9 : -hitWidth / 2}
                              y={dy - 14}
                              width={hitWidth}
                              height={28}
                              rx={5}
                            />
                          )}
                          {isWork ? (
                            <path className="anchor" d="M0 -4.5 4.5 0 0 4.5 -4.5 0Z" />
                          ) : (
                            <circle className="anchor" r={primary ? 5.2 : 2.9} />
                          )}
                          <circle className="atlas-ring" r={primary ? 12 : isWork ? 8 : 6} />
                          {primary && (
                            <circle className="atlas-ring" r={19} strokeDasharray="1 4" />
                          )}
                          <text
                            className="label"
                            x={dx}
                            y={dy}
                            textAnchor={dx < 0 ? "end" : dx > 0 ? "start" : "middle"}
                          >
                            {label}
                          </text>
                          {badge && (
                            <text className="badge" x={primary ? 16 : 9} y={-1}>
                              {badge}
                            </text>
                          )}
                        </g>
                      );
                    })}
                  </g>
                </g>
              </svg>
              {!visible.length || (query && !matched.size) ? (
                <div className="empty" role="status">
                  {failed ? (
                    <>
                      <p>技術マップを読み込めませんでした。</p>
                      <button
                        className="retry"
                        type="button"
                        disabled={loading}
                        onClick={() => void retry()}
                      >
                        {loading ? "読み込み中…" : "もう一度読み込む"}
                      </button>
                    </>
                  ) : (
                    <p>
                      {query
                        ? "条件に合うノードがありません。"
                        : "まだ表示できる作品がありません。"}
                    </p>
                  )}
                </div>
              ) : null}
              <div className="zoom" ref={zoom} aria-label="グラフの表示倍率">
                <button
                  id="zoom-out"
                  type="button"
                  aria-label="縮小"
                  onClick={() => changeZoom(1 / 1.25)}
                >
                  −
                </button>
                <button
                  id="reset-view"
                  type="button"
                  aria-label="表示倍率と位置を戻す"
                  onClick={() => setCamera(initialCamera)}
                >
                  {Math.round(camera.k * 100)}%
                </button>
                <button
                  id="zoom-in"
                  type="button"
                  aria-label="拡大"
                  onClick={() => changeZoom(1.25)}
                >
                  ＋
                </button>
              </div>
            </div>
            <footer className="map-foot">
              <div className="totals">
                <span>
                  <b>{model.works.length}</b> 投稿
                </span>
                <span>
                  <b>{model.tags.filter((n) => active.has(n.kind)).length}</b> タグ
                </span>
                <span>
                  <b>{edges.length}</b> つながり
                </span>
              </div>
            </footer>
          </section>
          <aside
            className={`details${portrait && !selected && popular.length ? " is-folded" : ""}`}
            aria-label="選んだ作品または技術タグの詳細"
          >
            <div className="details-head">
              <span>つながり</span>
              {selected && (
                <button id="clear" type="button" onClick={clearSelection}>
                  解除
                </button>
              )}
            </div>
            <div className="inspector" aria-live="polite">
              {!selected && portrait && popular.length ? (
                <details className="ranking-fold">
                  <summary>よく使われるタグ</summary>
                  {renderRelated()}
                </details>
              ) : (
                <>
                  {selected && (
                    <p className="inspector-kind" data-kind={selected.kind}>
                      {selected.kind === "work"
                        ? "作品"
                        : "技術タグ / " + TECH_GROUPS[selected.kind]}
                    </p>
                  )}
                  <h2 ref={panelTitle} tabIndex={-1}>
                    {selected?.label ?? "よく使われるタグ"}
                  </h2>
                  {selected ? (
                    <p className="desc">
                      {selected.kind === "work"
                        ? `${selected.status} / ${related.length} 件の技術タグ`
                        : `${related.length} 作品で使用${selected.related.length > related.length ? `（${selected.related.length} 投稿）` : ""}`}
                    </p>
                  ) : (
                    !related.length && <p className="desc">表示できる技術タグがありません。</p>
                  )}
                  {related.length > 0 && renderRelated()}
                  {selected?.kind === "work" && selected.url && (
                    <a href={selected.url} target="_blank" rel="noopener noreferrer">
                      作品を開く ↗
                    </a>
                  )}
                </>
              )}
            </div>
          </aside>
        </div>
        <p className="sr-only" aria-live="polite">
          {query ? `${matched.size} 件のノードが一致` : ""}
        </p>
      </div>
    </main>
  );
}
