"use client";

import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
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
  atlasGalleryHref,
  ATLAS_INITIAL_ZOOM,
  atlasLayout,
  buildTechGraph,
  normalizeTechGraphText,
  TECH_GROUPS,
  type TechGraphNode,
  type TechKind,
} from "@/lib/tech-graph-model";
import "./tech-graph.css";

const viewportQuery = "(max-width: 680px)";
const portraitQuery = viewportQuery + " and (orientation: portrait)";
const groups = Object.keys(TECH_GROUPS) as TechKind[];
const EDGE_FLOW_MS = 300;
function centeredCamera(k: number) {
  // Translations stay relative to the viewBox when the device rotates.
  const inset = (1 - k) / 2;
  return { x: inset, y: inset, k };
}
const initialCamera = centeredCamera(ATLAS_INITIAL_ZOOM);
const portraitCamera = centeredCamera(0.8);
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

function fitLabelsInViewport(
  svg: SVGSVGElement,
  layout: Atlas,
  nodes: readonly TechGraphNode[],
  refs: ReadonlyMap<string, SVGGElement>,
  selection: string,
  hovered: string,
) {
  const { w, h, primary } = layout;
  const fit = Math.min(svg.clientWidth / w, svg.clientHeight / h);
  if (fit <= 0) return;
  svg.style.setProperty("--atlas-label-fit", String(1 / fit));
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
  const used = points.map(({ n, x, y }) => {
    const padding = (n.id === primary ? 12 : n.kind === "work" ? 8 : 6) * Math.min(1, fit) + 2;
    return rect(x - padding, y - padding, 2 * padding, 2 * padding);
  });
  const priority = (n: TechGraphNode) =>
    n.id === selection
      ? 1000
      : n.id === hovered
        ? 900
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
    const leader = el.querySelector<SVGLineElement>(".atlas-label-leader");
    if (!label || !pad || !dot) continue;
    leader?.setAttribute("data-tucked", "");
    let nearest = 24;
    for (const p of points)
      if (p.n.id !== n.id) nearest = Math.min(nearest, Math.hypot(p.x - x, p.y - y));
    dot.setAttribute("r", String(Math.max(3, Math.min(12, nearest - 1)) / fit));
    if (layout.crowded && priority(n) < 100 && el.classList.contains("is-dim")) {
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
    if (n.id === primary || n.id === selection || n.id === hovered) {
      for (const dy of [15, -15, 19, -19, 23, -23, 27, -27, 32, -32, 38, -38, 46, -46])
        for (const dx of [0, 6, -6, 9, -9, 15, -15, 21, -21, 28, -28, 36, -36, 45, -45])
          options.push([dx, dy, true]);
      for (let distance = 40; distance <= 104; distance += 4)
        for (let slot = 0; slot < 32; slot++) {
          const angle = (slot * 2 * Math.PI) / 32;
          options.push([Math.cos(angle) * distance, Math.sin(angle) * distance, true]);
        }
    }
    const full = Array.from(atlasCaption(n, layout.crowded, true).label);
    const texts = [
      full.join(""),
      ...(fit < 0.5 ? [8, 6, 4] : [8])
        .filter((max) => full.length > max)
        .map((max) => full.slice(0, max - 1).join("") + "…"),
    ];
    let found = false;
    for (const text of texts) {
      label.textContent = text;
      const bounds = label.getBBox(),
        width = bounds.width * fit + 4,
        height = Math.max(12, bounds.height * fit + 2.5);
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
        if (leader && Math.hypot(dx, dy) > 32) {
          leader.setAttribute(
            "x2",
            String((Math.min(Math.max(x, candidate.l), candidate.r) - x) / fit),
          );
          leader.setAttribute(
            "y2",
            String((Math.min(Math.max(y, candidate.t), candidate.b) - y) / fit),
          );
          leader.removeAttribute("data-tucked");
        }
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
  const [hovered, setHovered] = useState("");
  const [active, setActive] = useState(() => new Set(groups));
  const [search, setSearch] = useState("");
  const [selection, setSelection] = useState<{ id: string; flowing: boolean } | null>(null);
  const chosen = selection?.id ?? "";
  const [adjustedCamera, setCamera] = useState<ReturnType<typeof centeredCamera> | null>(null);
  const defaultCamera = portrait ? portraitCamera : initialCamera;
  const camera = adjustedCamera ?? defaultCamera;
  const [grabbing, setGrabbing] = useState(false);
  const svg = useRef<SVGSVGElement>(null);
  const clearedTouch = useRef<{ x: number; y: number; until: number } | null>(null);
  const svgNodes = useRef(new Map<string, SVGGElement>());
  const panelTitle = useRef<HTMLHeadingElement>(null),
    searchBox = useRef<HTMLInputElement>(null);
  const focusAfterChoice = useRef(false),
    focusedGraph = useRef("");
  const drag = useRef<Drag | null>(null);
  const stream = useRef<PostEvents | null>(null);
  const [recent, setRecent] = useState(() => new Set<string>());

  const model = useMemo(() => buildTechGraph(posts), [posts]);
  const layout = useMemo(() => atlasLayout(model, portrait), [model, portrait]);
  const fitLabels = narrow || layout.crowded;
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
  const related = selected
    ? (selected.kind === "work" ? selected.related : selected.uniqueWorks).flatMap((id) => {
        const n = model.byId.get(id);
        return n && (n.kind === "work" || active.has(n.kind)) ? [n] : [];
      })
    : [];

  useEffect(() => {
    const small = window.matchMedia(viewportQuery);
    const tall = window.matchMedia(portraitQuery);
    const update = () => {
      setNarrow(small.matches);
      setPortrait(tall.matches);
    };
    update();
    small.addEventListener("change", update);
    tall.addEventListener("change", update);
    const multi = (event: PointerEvent) => {
      if (drag.current && event.pointerType === "touch" && event.pointerId !== drag.current.id)
        drag.current.tap = false;
    };
    window.addEventListener("pointerdown", multi, true);
    return () => {
      small.removeEventListener("change", update);
      tall.removeEventListener("change", update);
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
    if (fitLabels && svg.current)
      fitLabelsInViewport(
        svg.current,
        layout,
        visible,
        svgNodes.current,
        selected?.id ?? "",
        hovered,
      );
  }, [fitLabels, layout, visible, selected, hovered]);
  useLayoutEffect(() => {
    const element = svg.current;
    if (!fitLabels || !element) return;
    placeLabels();
    const observer = new ResizeObserver(placeLabels);
    observer.observe(element);
    return () => observer.disconnect();
  }, [fitLabels, placeLabels, search]);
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
    (ratio: number, x = 0.5, y = 0.5) => {
      setCamera((adjusted) => {
        const previous = adjusted ?? defaultCamera;
        const k = Math.max(0.58, Math.min(3.5, previous.k * ratio)),
          r = k / previous.k;
        return { x: x - (x - previous.x) * r, y: y - (y - previous.y) * r, k };
      });
    },
    [defaultCamera],
  );
  useEffect(() => {
    const element = svg.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      if (drag.current) drag.current.tap = false;
      const p = point(event.clientX, event.clientY);
      changeZoom(event.deltaY < 0 ? 1.13 : 1 / 1.13, p.x / layout.w, p.y / layout.h);
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [changeZoom, layout.w, layout.h]);

  useEffect(() => {
    if (!selection?.flowing) return;
    const timer = window.setTimeout(() => {
      setSelection((current) =>
        current === selection ? { ...selection, flowing: false } : current,
      );
    }, EDGE_FLOW_MS + 48); // Allow the final CSS animation frame to finish before unmounting.
    return () => window.clearTimeout(timer);
  }, [selection]);

  function select(id: string, origin: "graph" | "panel" | "search", viaKeyboard = false) {
    const next = selected?.id === id ? "" : id;
    if (origin !== "panel") focusedGraph.current = next;
    focusAfterChoice.current = Boolean(next && (origin === "panel" || viaKeyboard));
    setSelection(
      next
        ? {
            id: next,
            flowing: !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
          }
        : null,
    );
  }
  const clearSelection = useCallback(() => {
    setSelection(null);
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
      x: p.x / layout.w - camera.x,
      y: p.y / layout.h - camera.y,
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
    setCamera((previous) => ({
      k: (previous ?? defaultCamera).k,
      x: p.x / layout.w - current.x,
      y: p.y / layout.h - current.y,
    }));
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
      if (event.pointerType === "touch")
        clearedTouch.current = {
          x: event.clientX,
          y: event.clientY,
          until: performance.now() + 500,
        };
      focusedGraph.current = "";
      setSelection(null);
    }
  }
  function onSearchKey(event: ReactKey<HTMLInputElement>) {
    if (event.key !== "Enter" || !query) return;
    const first = visible.find((n) => matched.has(n.id));
    if (first) {
      event.preventDefault();
      select(first.id, "search", true);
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
                setSelection(null);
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
                      if (selected?.kind === kind) setSelection(null);
                    } else next.add(kind);
                    setActive(next);
                  }}
                >
                  <span className="signal" aria-hidden="true">
                    {active.has(kind) ? "✓" : "□"}
                  </span>
                  <span>{TECH_GROUPS[kind]}</span>
                </button>
              ))}
          </div>
        </div>
        {query && visible.length > 0 && (
          <div className="atlas-query-status">
            <p role="status">
              {matched.size ? matched.size + "件一致" : "一致する作品・技術タグがありません。"}
            </p>
            {!matched.size && (
              <button type="button" onClick={clearSelection}>
                検索を解除
              </button>
            )}
          </div>
        )}
        <div className="workspace">
          <section className="map-pane" aria-label="星図">
            <div className="viewport">
              <svg
                id="graph"
                ref={svg}
                data-desktop-fit={fitLabels || undefined}
                style={
                  {
                    "--atlas-idle-edge": layout.idleEdge,
                    "--atlas-edge-flow-duration": `${EDGE_FLOW_MS}ms`,
                  } as CSSProperties
                }
                viewBox={`0 0 ${layout.w} ${layout.h}`}
                role="group"
                aria-label="作品と技術タグのグラフ"
                className={`graph${grabbing ? " is-grabbing" : ""}`}
                onPointerDownCapture={() => {
                  clearedTouch.current = null;
                }}
                onClickCapture={(event) => {
                  const tap = clearedTouch.current;
                  if (
                    tap &&
                    performance.now() < tap.until &&
                    Math.hypot(tap.x - event.clientX, tap.y - event.clientY) < 8
                  ) {
                    clearedTouch.current = null;
                    event.stopPropagation();
                  }
                }}
                onPointerDown={start}
                onPointerMove={move}
                onPointerUp={finish}
                onPointerCancel={finish}
                onLostPointerCapture={finish}
              >
                <g
                  id="camera"
                  transform={`translate(${camera.x * layout.w} ${camera.y * layout.h}) scale(${camera.k})`}
                >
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
                    {layout.orbits.map(({ rx, ry, kind }, i) => (
                      <ellipse
                        className="atlas-orbit"
                        key={i}
                        cx={layout.x}
                        cy={layout.y}
                        rx={rx}
                        ry={ry}
                        transform={`rotate(${layout.tilt} ${layout.x} ${layout.y})`}
                        strokeDasharray={kind === "guide" ? "1 7" : undefined}
                      />
                    ))}
                    <path
                      className="atlas-orbit axis"
                      d={`M 44 ${layout.h * 0.47} H ${layout.w - 44} M ${layout.w * 0.51} 37 V ${layout.h - 37}`}
                    />
                  </g>
                  <g id="links" aria-hidden="true">
                    {edges.map((e) => {
                      const a = layout.coordinates.get(e.work),
                        b = layout.coordinates.get(e.tag);
                      if (!a || !b) return null;
                      const [x1, y1] = a,
                        [x2, y2] = b,
                        dx = x2 - x1,
                        dy = y2 - y1;
                      const handleA = portrait
                        ? `${x1} ${y1 + dy * 0.57}`
                        : `${x1 + dx * 0.57} ${y1}`;
                      const handleB = portrait
                        ? `${x2} ${y1 + dy * 0.45}`
                        : `${x1 + dx * 0.45} ${y2}`;
                      const forward = `M ${x1} ${y1} C ${handleA} ${handleB} ${x2} ${y2}`;
                      const fromTag = selected?.id === e.tag;
                      const connected = fromTag || selected?.id === e.work;
                      const state = selected ? (connected ? " is-hot" : " is-dim") : "";
                      return (
                        <Fragment key={`${e.work}:${e.tag}`}>
                          <path
                            className={`link atlas-edge${state}`}
                            data-kind={e.kind}
                            d={forward}
                          />
                          {selection?.flowing && connected && (
                            <path
                              key={selection.id}
                              className="atlas-edge-flow"
                              pathLength={100}
                              data-kind={e.kind}
                              d={
                                fromTag
                                  ? `M ${x2} ${y2} C ${handleB} ${handleA} ${x1} ${y1}`
                                  : forward
                              }
                            />
                          )}
                        </Fragment>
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
                              select(node.id, "graph", true);
                            }
                          }}
                          onPointerEnter={(event) => {
                            if (
                              fitLabels &&
                              !narrow &&
                              event.currentTarget
                                .querySelector(".label")
                                ?.hasAttribute("data-tucked")
                            )
                              setHovered(node.id);
                          }}
                          onPointerLeave={() => {
                            if (fitLabels && !narrow)
                              setHovered((id) => (id === node.id ? "" : id));
                          }}
                          onFocus={() => {
                            if (fitLabels && !narrow) setHovered(node.id);
                          }}
                          onBlur={() => {
                            if (fitLabels && !narrow)
                              setHovered((id) => (id === node.id ? "" : id));
                          }}
                        >
                          <title>{node.label}</title>
                          {fitLabels ? (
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
                          {fitLabels && (
                            <line
                              className="atlas-label-leader"
                              aria-hidden="true"
                              data-tucked=""
                            />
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
              {!visible.length ? (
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
                    <p>まだ表示できる作品がありません。</p>
                  )}
                </div>
              ) : null}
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
          {selected && (
            <section
              className="atlas-selection-info"
              aria-label="選んだ作品・技術の情報"
              data-side={
                (layout.coordinates.get(selected.id)?.[0] ?? layout.w / 2) > layout.w / 2
                  ? "left"
                  : "right"
              }
            >
              <h2 ref={panelTitle} tabIndex={-1} data-kind={selected.kind} aria-live="polite">
                {selected.label}
              </h2>
              <p className="atlas-info-caption">
                {selected.kind === "work" ? "使用技術" : "使用作品（" + related.length + "）"}
              </p>
              {related.length ? (
                <ul className="atlas-info-items">
                  {related.map((node) => (
                    <li key={node.id}>
                      <button
                        type="button"
                        className="atlas-info-link"
                        data-kind={node.kind}
                        onClick={() => select(node.id, "panel")}
                      >
                        {node.label}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="atlas-info-caption">
                  {selected.kind === "work"
                    ? "技術タグはまだありません。"
                    : "表示中の作品はありません。"}
                </p>
              )}
              <a
                className="atlas-info-link atlas-info-detail"
                href={atlasGalleryHref(selected.label)}
              >
                詳細 →
              </a>
            </section>
          )}
        </div>
      </div>
    </main>
  );
}
