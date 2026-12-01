// SVG drawing canvas. DXF is Y-up and SVG is Y-down: every coordinate is written with
// y negated (no scale(-1) transform, so text is never mirrored).
import { entityBbox } from "./dxf-engine.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const MAX_RENDERED = 20000;
const MIN_ZOOM = 0.05;
const MAX_ZOOM = 400;

// Dark, quiet engineering line colors. Red is reserved for highlights.
const HINTS = [
  [/WALL|DECK/i, "#141C24"],
  [/GLAZ|PED|APPL/i, "#2B5782"],
  [/DOOR|ESCAPE|FIXT/i, "#135A60"],
  [/CASE|EQPT|FDN|CRANE/i, "#66482C"],
  [/ANNO|DIM|SHFT/i, "#4A5868"],
];
const CYCLE = ["#26384A", "#2B5782", "#135A60", "#66482C", "#4A5868"];

export function layerColor(name, index = 0) {
  return HINTS.find(([pattern]) => pattern.test(name))?.[1] ?? CYCLE[index % CYCLE.length];
}

const num = (value) => String(Math.round(value * 10000) / 10000);

const polar = (arc, angle) => {
  const radians = (angle * Math.PI) / 180;
  return { x: arc.cx + arc.radius * Math.cos(radians), y: arc.cy + arc.radius * Math.sin(radians) };
};

/**
 * SVG path for a DXF ARC, which runs counter-clockwise from start to end. Negating y
 * keeps that on-screen direction, which in SVG terms is sweep-flag 0. Returns null for
 * a full turn (draw a circle) and "" for a degenerate arc.
 */
export function arcPath(arc) {
  const sweep = (((arc.endAngle - arc.startAngle) % 360) + 360) % 360;
  if (arc.radius <= 0) return "";
  if (sweep === 0) return arc.endAngle === arc.startAngle ? "" : null;
  const from = polar(arc, arc.startAngle);
  const to = polar(arc, arc.endAngle);
  return `M ${num(from.x)} ${num(-from.y)} A ${num(arc.radius)} ${num(arc.radius)} 0 ${sweep > 180 ? 1 : 0} 0 ${num(to.x)} ${num(-to.y)}`;
}

export function polylinePath(entity) {
  if (!entity.vertices.length) return "";
  const body = entity.vertices.map((v, i) => `${i ? "L" : "M"} ${num(v.x)} ${num(-v.y)}`).join(" ");
  return entity.closed ? `${body} Z` : body;
}

/** Drops MTEXT formatting codes and splits paragraphs. */
export function mtextLines(content) {
  return content
    .replace(/\\P/g, "\n")
    .replace(/\\[ACFHQTWfp][^;\\]*;/g, "")
    .replace(/\\[LlOoKk]/g, "")
    .replace(/[{}]/g, "")
    .split("\n");
}

/** A 1, 2 or 5 times a power of ten that gives about `count` steps across `span`. */
export function niceStep(span, count = 14) {
  const raw = span / count;
  if (!(raw > 0)) return 1;
  const base = 10 ** Math.floor(Math.log10(raw));
  return base * [1, 2, 5, 10].find((m) => m * base >= raw);
}

/** Straight segments that stand for an entity when placing a highlight label, in SVG coordinates. */
function inkSegments(entity) {
  const path = (points) => points.slice(1).map((p, i) => [points[i].x, -points[i].y, p.x, -p.y]);
  const curve = (start, sweep) => path(Array.from({ length: 25 }, (_, i) => polar(entity, start + (sweep * i) / 24)));
  switch (entity.type) {
    case "LINE":
      return [[entity.x1, -entity.y1, entity.x2, -entity.y2]];
    case "LWPOLYLINE":
      return path(entity.closed ? [...entity.vertices, entity.vertices[0]] : entity.vertices);
    case "CIRCLE":
      return curve(0, 360);
    case "ARC":
      return curve(entity.startAngle, (((entity.endAngle - entity.startAngle) % 360) + 360) % 360);
    case "TEXT": {
      // The middle of the lettering, 0.6 em per monospace character.
      const length = entity.content.length * entity.height * 0.75;
      const angle = ((entity.rotation || 0) * Math.PI) / 180;
      const lift = entity.height * 0.5;
      const x = entity.x - Math.sin(angle) * lift;
      const y = entity.y + Math.cos(angle) * lift;
      return path([{ x, y }, { x: x + Math.cos(angle) * length, y: y + Math.sin(angle) * length }]);
    }
    default:
      return [];
  }
}

/** True when a segment touches an axis-aligned box (Liang-Barsky clipping). */
function crosses([x1, y1, x2, y2], box) {
  let t0 = 0;
  let t1 = 1;
  const dx = x2 - x1;
  const dy = y2 - y1;
  for (const [p, q] of [[-dx, x1 - box.minX], [dx, box.maxX - x1], [-dy, y1 - box.minY], [dy, box.maxY - y1]]) {
    if (p === 0) {
      if (q < 0) return false;
      continue;
    }
    const t = q / p;
    if (p < 0) t0 = Math.max(t0, t);
    else t1 = Math.min(t1, t);
    if (t0 > t1) return false;
  }
  return true;
}

export class DrawingView {
  constructor(svg, onZoom) {
    this.svg = svg;
    this.onZoom = onZoom;
    this.grid = this.node("g", { class: "cad-grid" });
    this.content = this.node("g", { class: "cad-content" });
    this.overlay = this.node("g", { class: "cad-overlay" });
    svg.replaceChildren(this.grid, this.content, this.overlay);
    this.layerGroups = new Map();
    this.entityNodes = new Map();
    this.view = { x: 0, y: 0, w: 1000, h: 700 };
    this.fitWidth = 1000;
    this.extent = 1000;
    this.insertSize = 20;
    this.bbox = null;
    this.highlight = null;
    this.hidden = new Set();
    this.drag = null;
    this.frame = null;
    this.truncated = false;
    // True until the visitor or a highlight moves the view; a resize then fits again.
    this.fitted = true;
    this.listen();
  }

  node(tag, attributes = {}, text = null) {
    const element = this.svg.ownerDocument?.createElementNS?.(SVG_NS, tag)
      ?? globalThis.document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
    if (text !== null) element.textContent = text;
    return element;
  }

  size() {
    return { width: this.svg.clientWidth || 900, height: this.svg.clientHeight || 600 };
  }

  /** Drawing units per screen pixel. */
  unitsPerPixel() {
    return this.view.w / this.size().width;
  }

  setDrawing(doc, geometry) {
    this.bbox = geometry.bbox;
    this.extent = geometry.bbox ? Math.max(geometry.bbox.width, geometry.bbox.height) || 100 : 100;
    this.insertSize = this.extent * 0.012;
    this.layerGroups = new Map();
    this.entityNodes = new Map();
    this.highlight = null;
    this.truncated = doc.entities.length > MAX_RENDERED;
    geometry.layers.forEach((layer, index) => {
      this.layerGroups.set(layer.name, this.node("g", {
        "data-layer": layer.name,
        stroke: layerColor(layer.name, index),
        color: layerColor(layer.name, index),
      }));
    });
    for (const entity of doc.entities.slice(0, MAX_RENDERED)) {
      const element = this.shape(entity);
      if (!element) continue;
      this.entityNodes.set(entity.id, entity);
      this.layerGroups.get(entity.layer)?.append(element);
    }
    this.content.replaceChildren(...this.layerGroups.values());
    this.fit();
  }

  shape(entity) {
    const line = { fill: "none", "vector-effect": "non-scaling-stroke" };
    switch (entity.type) {
      case "LINE":
        return this.node("line", { x1: entity.x1, y1: -entity.y1, x2: entity.x2, y2: -entity.y2, ...line });
      case "LWPOLYLINE": {
        const d = polylinePath(entity);
        return d ? this.node("path", { d, ...line }) : null;
      }
      case "CIRCLE":
        return entity.radius > 0
          ? this.node("circle", { cx: entity.cx, cy: -entity.cy, r: entity.radius, ...line }) : null;
      case "ARC": {
        const d = arcPath(entity);
        if (d === null) return this.node("circle", { cx: entity.cx, cy: -entity.cy, r: entity.radius, ...line });
        return d ? this.node("path", { d, ...line }) : null;
      }
      case "TEXT":
      case "MTEXT": {
        const height = entity.height > 0 ? entity.height : this.extent * 0.012;
        const y = -entity.y;
        const attributes = { x: entity.x, y, "font-size": height * 1.25, class: "cad-text", stroke: "none", fill: "currentColor" };
        if (entity.rotation) attributes.transform = `rotate(${-entity.rotation} ${entity.x} ${y})`;
        const rows = entity.type === "MTEXT" ? mtextLines(entity.content) : [entity.content];
        if (rows.length === 1) return this.node("text", attributes, rows[0]);
        const text = this.node("text", attributes);
        text.append(...rows.map((row, i) => this.node("tspan", { x: entity.x, dy: i ? height * 1.6 : 0 }, row)));
        return text;
      }
      case "INSERT": {
        const size = this.insertSize;
        const x = entity.x;
        const y = -entity.y;
        const group = this.node("g");
        group.append(
          this.node("path", { d: `M ${x - size} ${y} H ${x + size} M ${x} ${y - size} V ${y + size}`, ...line }),
          this.node("text", { x: x + size * 1.2, y: y - size * 0.4, "font-size": size * 1.3, class: "cad-text", stroke: "none", fill: "currentColor" }, entity.blockName),
        );
        return group;
      }
      default:
        return null;
    }
  }

  setHiddenLayers(hidden) {
    this.hidden = hidden;
    for (const [name, group] of this.layerGroups) {
      group.setAttribute("display", hidden.has(name) ? "none" : "inline");
    }
    this.drawHighlight();
  }

  // ------------------------------------------------------------ view box

  fitView() {
    const { width, height } = this.size();
    const box = this.bbox ?? { minX: 0, minY: 0, width: 1000, height: 700 };
    const w = (box.width || this.extent) * 1.1;
    const h = (box.height || this.extent) * 1.1;
    const scale = Math.max(w / width, h / height);
    const viewW = scale * width;
    const viewH = scale * height;
    return {
      x: box.minX + box.width / 2 - viewW / 2,
      y: -(box.minY + box.height / 2) - viewH / 2,
      w: viewW,
      h: viewH,
    };
  }

  fit() {
    this.stopAnimation();
    const view = this.fitView();
    this.fitWidth = view.w;
    this.fitted = true;
    this.apply(view);
  }

  zoomPercent() {
    return Math.round((this.fitWidth / this.view.w) * 100);
  }

  /** factor > 1 zooms in. anchor is in SVG user units and stays put on screen. */
  zoomBy(factor, anchor = null) {
    this.stopAnimation();
    this.fitted = false;
    const { x, y, w, h } = this.view;
    const point = anchor ?? { x: x + w / 2, y: y + h / 2 };
    const width = Math.min(this.fitWidth / MIN_ZOOM, Math.max(this.fitWidth / MAX_ZOOM, w / factor));
    const ratio = width / w;
    this.apply({ x: point.x - (point.x - x) * ratio, y: point.y - (point.y - y) * ratio, w: width, h: h * ratio });
  }

  resetZoom() {
    this.zoomBy(this.view.w / this.fitWidth);
  }

  apply(view) {
    this.view = view;
    this.svg.setAttribute("viewBox", `${view.x} ${view.y} ${view.w} ${view.h}`);
    this.drawGrid();
    this.drawHighlight();
    this.onZoom?.(this.zoomPercent());
  }

  resize() {
    if (this.fitted) {
      this.fit();
      return;
    }
    const { width, height } = this.size();
    const { x, y, w, h } = this.view;
    const nextH = (w * height) / width;
    this.fitWidth = this.fitView().w;
    this.apply({ x, y: y + (h - nextH) / 2, w, h: nextH });
  }

  drawGrid() {
    const { x, y, w, h } = this.view;
    const step = niceStep(w);
    const lines = [];
    for (let gx = Math.floor(x / step) * step; gx <= x + w; gx += step) lines.push(`M ${num(gx)} ${num(y)} V ${num(y + h)}`);
    for (let gy = Math.floor(y / step) * step; gy <= y + h; gy += step) lines.push(`M ${num(x)} ${num(gy)} H ${num(x + w)}`);
    this.grid.replaceChildren(this.node("path", { d: lines.join(" "), fill: "none", "vector-effect": "non-scaling-stroke" }));
  }

  // ------------------------------------------------------------ highlight

  /**
   * target: {label, x, y, bbox, entityId} in DXF coordinates, or null to clear.
   * With center, the view moves so the target sits in the middle with context around it.
   */
  setHighlight(target, { center = false } = {}) {
    this.highlight = target;
    if (!target || !center) {
      this.drawHighlight();
      return;
    }
    const entity = this.entityNodes.get(target.entityId);
    const box = (entity && entityBbox(entity)) || target.bbox;
    const { width, height } = this.size();
    const aspect = width / height;
    // Reach from the labelled point to the far side of the entity, so both stay visible.
    const reachX = box ? Math.max(Math.abs(box.maxX - target.x), Math.abs(target.x - box.minX)) * 2.4 : 0;
    const reachY = box ? Math.max(Math.abs(box.maxY - target.y), Math.abs(target.y - box.minY)) * 2.4 : 0;
    const w = Math.max(reachX, reachY * aspect, this.extent * 0.35, this.extent * 0.25 * aspect);
    this.animate({ x: target.x - w / 2, y: -target.y - w / aspect / 2, w, h: w / aspect });
  }

  stopAnimation() {
    if (this.frame !== null) globalThis.cancelAnimationFrame?.(this.frame);
    this.frame = null;
  }

  animate(to) {
    this.stopAnimation();
    this.fitted = false;
    const still = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (!globalThis.requestAnimationFrame || still || globalThis.document?.hidden) {
      this.apply(to);
      return;
    }
    const from = { ...this.view };
    let start = null;
    const step = (now) => {
      start ??= now;
      const t = Math.min(1, (now - start) / 260);
      const k = 1 - (1 - t) ** 3;
      this.apply(Object.fromEntries(Object.keys(to).map((key) => [key, from[key] + (to[key] - from[key]) * k])));
      this.frame = t < 1 ? globalThis.requestAnimationFrame(step) : null;
    };
    this.frame = globalThis.requestAnimationFrame(step);
  }

  /** Red dashed extent, the entity retraced in red, and a straight leader to the label. */
  drawHighlight() {
    const target = this.highlight;
    if (!target) {
      this.overlay.replaceChildren();
      return;
    }
    const px = this.unitsPerPixel();
    const fixed = { fill: "none", "vector-effect": "non-scaling-stroke" };
    const parts = [];
    const entity = this.entityNodes.get(target.entityId);
    if (entity && entity.type !== "TEXT" && entity.type !== "MTEXT") {
      const trace = this.shape(entity);
      if (trace) {
        trace.setAttribute("class", "cad-trace");
        parts.push(trace);
      }
    }
    const box = target.bbox ?? { minX: target.x, maxX: target.x, minY: target.y, maxY: target.y };
    const pad = 7 * px;
    const half = 9 * px;
    const cx = (box.minX + box.maxX) / 2;
    const cy = -(box.minY + box.maxY) / 2;
    const w = Math.max(box.maxX - box.minX + pad * 2, half * 2);
    const h = Math.max(box.maxY - box.minY + pad * 2, half * 2);
    parts.push(this.node("rect", { x: cx - w / 2, y: cy - h / 2, width: w, height: h, class: "cad-extent", ...fixed }));

    // 7.25 px is the advance of one 12 px monospace character.
    const textWidth = target.label.length * 7.25 * px;
    const { fromX, fromY, elbowX, elbowY, textX, endX } = this.placeLabel({ cx, cy, w, h }, textWidth, px);
    // A flat paper-colored text mask, as in CAD, keeps drawing text from showing through.
    parts.push(
      this.node("path", { d: `M ${fromX} ${fromY} L ${elbowX} ${elbowY} L ${endX} ${elbowY}`, class: "cad-leader", ...fixed }),
      this.node("rect", { x: textX - 3 * px, y: elbowY - 9 * px, width: textWidth + 6 * px, height: 18 * px, fill: "#FAFCFE", stroke: "none", class: "cad-mask" }),
      this.node("text", { x: textX, y: elbowY + 4 * px, "font-size": 12 * px, class: "cad-label" }, target.label),
    );
    this.overlay.replaceChildren(...parts);
  }

  /**
   * Choose where the highlight label goes: the spot in view that covers the least drawing
   * linework. Spots are tried nearest first, above before below, starting on the side with
   * more room; the first one on blank paper wins.
   */
  placeLabel({ cx, cy, w, h }, textWidth, px) {
    const view = this.view;
    const roomRight = cx < view.x + view.w / 2;
    const ink = [...this.entityNodes.values()]
      .filter((entity) => !this.hidden.has(entity.layer))
      .flatMap(inkSegments);
    let best = null;
    // Lifts above the extent are positive; negative ones hang below it.
    for (const lift of [26, -26, 52, -52, 84, -84, 124, -124, 176, -176, 240, -240]) {
      for (const toRight of [roomRight, !roomRight]) {
        for (const reach of [36, 96]) {
          const side = toRight ? 1 : -1;
          const fromX = cx + (side * w) / 2;
          const fromY = lift > 0 ? cy - h / 2 : cy + h / 2;
          const elbowY = Math.min(view.y + view.h - 20 * px, Math.max(view.y + 20 * px, fromY - lift * px));
          const wanted = toRight ? fromX + reach * px : fromX - reach * px - textWidth;
          // On a narrow canvas the label slides back inside the view.
          const textX = Math.max(view.x + 6 * px, Math.min(wanted, view.x + view.w - textWidth - 6 * px));
          const box = { minX: textX - 5 * px, maxX: textX + textWidth + 5 * px, minY: elbowY - 11 * px, maxY: elbowY + 11 * px };
          // Covering the highlighted extent itself is worse than covering any linework.
          const onTarget = box.minX < cx + w / 2 && box.maxX > cx - w / 2 && box.minY < cy + h / 2 && box.maxY > cy - h / 2;
          const score = ink.filter((segment) => crosses(segment, box)).length + (onTarget ? 1000 : 0);
          if (!best || score < best.score) {
            const endX = toRight ? textX - 4 * px : textX + textWidth + 4 * px;
            best = { score, fromX, fromY, elbowX: fromX + side * 22 * px, elbowY, textX, endX };
          }
          if (score === 0) return best;
        }
      }
    }
    return best;
  }

  // ------------------------------------------------------------ pointer input

  pointFromEvent(event) {
    const rect = this.svg.getBoundingClientRect();
    return {
      x: this.view.x + ((event.clientX - rect.left) / rect.width) * this.view.w,
      y: this.view.y + ((event.clientY - rect.top) / rect.height) * this.view.h,
    };
  }

  listen() {
    this.svg.addEventListener("wheel", (event) => {
      event.preventDefault();
      this.zoomBy(Math.exp(-event.deltaY * 0.0015), this.pointFromEvent(event));
    }, { passive: false });
    this.svg.addEventListener("pointerdown", (event) => {
      // Touch scrolls the page; the zoom buttons and Fit work on phones.
      if (event.button !== 0 || event.pointerType === "touch") return;
      this.stopAnimation();
      this.drag = { x: event.clientX, y: event.clientY };
      this.svg.setPointerCapture?.(event.pointerId);
    });
    this.svg.addEventListener("pointermove", (event) => {
      if (!this.drag) return;
      const px = this.unitsPerPixel();
      const dx = (event.clientX - this.drag.x) * px;
      const dy = (event.clientY - this.drag.y) * px;
      this.drag = { x: event.clientX, y: event.clientY };
      this.fitted = false;
      this.apply({ ...this.view, x: this.view.x - dx, y: this.view.y - dy });
    });
    const end = () => {
      this.drag = null;
    };
    this.svg.addEventListener("pointerup", end);
    this.svg.addEventListener("pointercancel", end);
  }
}
