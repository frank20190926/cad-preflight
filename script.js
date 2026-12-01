// CADPreflight page. App.page is the only state object: the page's own controls and the
// agent's website_* tools (site-actions.js) call the same methods on it.
import { analyzeDxf, computeGeometry, auditDocument, scrubAndWriteDxf, formatAuditMarkdown } from "./dxf-engine.js";
import { SAMPLE_DRAWINGS } from "./sample-drawings.js";
import {
  SnippetTools, AREA_NOTE, clip, roundBox, publicUnits, sortFindings, compactFinding,
  compactLayer, compactRegion, compactTotals, byteLength, fitResult,
} from "./bridge/bridge-actions.js";
import { DrawingView, layerColor } from "./drawing-view.js";

export const PRIVACY_STATEMENT = "DXF parsing, geometry, and audit run locally in your browser. Nothing is uploaded to a server. If you enable the AI assistant below, messages and tool results go to the LLM provider you configure.";
export const SCRUB_NOTICE = "Scrubbed DXF output is a minimal ASCII DXF (block definitions and layouts are not preserved). Always keep your original source file.";

const MAX_FILE_CHARS = 10_000_000;
const MAX_LIST_ROWS = 500;
const FORMATS = ["dxf", "markdown"];
const SCRUB_LABELS = {
  scrubPrivate: "Scrub private headers & text",
  removeDegenerate: "Remove degenerate geometry",
  declareOrphanLayers: "Declare orphan layers",
  closeNearClosed: "Close near-closed outlines",
};

const refuse = (field, reason) => ({ ok: false, reason, field });
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** A download name that does not repeat emails or forbidden terms from the source name. */
function safeBaseName(name, terms) {
  let base = name.replace(/\.dxf$/i, "").replace(/[^\s@]+@[^\s@]+/g, "redacted");
  for (const term of terms) {
    base = base.replace(new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "redacted");
  }
  return base.replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "drawing";
}

class PreflightPage {
  constructor() {
    this.version = 0;
    this.drawing = null;
    this.hiddenLayers = new Set();
    this.focusedFindingId = null;
    this.focusedRegionId = null;
    this.forbiddenTerms = [];
    this.scrubOptions = { scrubPrivate: true, removeDegenerate: true, declareOrphanLayers: true, closeNearClosed: true };
    this.latestExport = null;
    this.latestExportContent = "";
    this.exportCount = 0;
    this.previewCache = null;
    this.view = null;
    this.loadSample(SAMPLE_DRAWINGS[0].id);
  }

  notify(change) {
    this.view?.update(change);
  }

  // ------------------------------------------------------------ reads

  sampleIds() {
    return SAMPLE_DRAWINGS.map((s) => s.id);
  }

  drawingSummary() {
    const d = this.drawing;
    return {
      name: clip(d.name, 160),
      source: d.source,
      sampleId: d.sampleId,
      entityCount: d.geometry.totalEntities,
      dxfLines: d.doc.rawLineCount,
    };
  }

  auditSummary() {
    const { verdict, errorCount, warningCount, infoCount } = this.drawing.audit;
    return { verdict, errorCount, warningCount, infoCount };
  }

  exportRecord() {
    if (!this.latestExport) return null;
    return {
      ...this.latestExport,
      actionsApplied: this.latestExport.actionsApplied.slice(0, 12),
      stale: this.latestExport.drawingVersion !== this.version,
    };
  }

  pageFacts() {
    const doc = globalThis.document;
    const here = globalThis.location?.href;
    return {
      privacy: PRIVACY_STATEMENT,
      scrubNotice: SCRUB_NOTICE,
      areaNote: AREA_NOTE,
      trustdeskUrl: doc?.getElementById("trustdesk-link")?.getAttribute("href") ?? null,
      networkUrl: here ? new URL("./cad_preflight", here).href : null,
    };
  }

  getState() {
    const { geometry, audit } = this.drawing;
    const findings = sortFindings(audit.findings);
    return fitResult((caps) => ({
      version: this.version,
      samples: SAMPLE_DRAWINGS.map(({ id, title, discipline, expectedVerdict }) => ({ id, title, discipline, expectedVerdict })),
      activeDrawing: this.drawingSummary(),
      units: publicUnits(geometry.units),
      bbox: roundBox(geometry.bbox),
      audit: {
        ...this.auditSummary(),
        findingsTotal: findings.length,
        findingsTruncated: findings.length > caps.findings,
        findings: findings.slice(0, caps.findings).map(compactFinding),
      },
      geometry: {
        totals: compactTotals(geometry.totals),
        layersTruncated: geometry.layers.length > caps.layers,
        layers: geometry.layers.slice(0, caps.layers).map(compactLayer),
        closedRegionsTotal: geometry.closedRegions.length,
        closedRegions: geometry.closedRegions.slice(0, caps.regions).map(compactRegion),
      },
      hiddenLayers: [...this.hiddenLayers].slice(0, caps.layers).map((n) => clip(n, 80)),
      focusedFindingId: this.focusedFindingId,
      focusedRegionId: this.focusedRegionId,
      forbiddenTerms: [...this.forbiddenTerms],
      scrubOptions: { ...this.scrubOptions },
      latestExport: this.exportRecord(),
      pageFacts: this.pageFacts(),
    }), { findings: 60, layers: 60, regions: 40 });
  }

  auditSnippet(dxfText, forbiddenTerms) {
    return SnippetTools.audit(dxfText, forbiddenTerms);
  }

  measureSnippet(dxfText) {
    return SnippetTools.measure(dxfText);
  }

  // ------------------------------------------------------------ operations

  changed(change) {
    this.version += 1;
    this.previewCache = null;
    this.notify(change);
  }

  receipt(extra = {}) {
    return { ok: true, version: this.version, ...extra };
  }

  openDrawing(next) {
    this.drawing = next;
    this.hiddenLayers = new Set();
    this.focusedFindingId = null;
    this.focusedRegionId = null;
    this.changed("drawing");
    return this.receipt({ activeDrawing: this.drawingSummary(), audit: this.auditSummary() });
  }

  loadSample(sampleId) {
    const sample = SAMPLE_DRAWINGS.find((s) => s.id === sampleId);
    if (!sample) return refuse("sampleId", `Unknown sample. Available: ${this.sampleIds().join(", ")}.`);
    const analysis = analyzeDxf(sample.dxfText, { forbiddenTerms: this.forbiddenTerms });
    if (!analysis.ok) return refuse("sampleId", `The sample could not be read: ${analysis.error.message}`);
    return this.openDrawing({
      source: "sample", sampleId: sample.id, name: `${sample.id}.dxf`, title: sample.title,
      doc: analysis.doc, geometry: analysis.geometry, audit: analysis.audit,
    });
  }

  /** For the page's file picker and drop zone only; agents cannot upload files. */
  loadCustomDxf(fileName, dxfText) {
    if (typeof fileName !== "string" || !/\.dxf$/i.test(fileName.trim())) {
      return refuse("fileName", "Only ASCII .dxf files can be read. Binary .dwg files are not supported; export an ASCII DXF from your CAD application.");
    }
    if (typeof dxfText !== "string" || !dxfText.trim()) return refuse("dxfText", "The file is empty.");
    if (dxfText.length > MAX_FILE_CHARS) return refuse("dxfText", "The file is over 10 million characters, the limit for in-browser checking.");
    if (/^AutoCAD Binary DXF|^AC10\d\d/.test(dxfText)) {
      return refuse("dxfText", "This is a binary DWG or binary DXF file. Export an ASCII DXF and load that.");
    }
    const analysis = analyzeDxf(dxfText, { forbiddenTerms: this.forbiddenTerms });
    if (!analysis.ok) {
      return refuse("dxfText", `Could not read the DXF (line ${analysis.error.line}): ${analysis.error.message}`);
    }
    return this.openDrawing({
      source: "file", sampleId: null, name: fileName.trim(), title: fileName.trim(),
      doc: analysis.doc, geometry: analysis.geometry, audit: analysis.audit,
    });
  }

  findingTarget(finding) {
    if (!finding?.location) return null;
    const { x, y, bbox } = finding.location;
    return {
      x, y, bbox, entityId: finding.entityId,
      label: `${finding.id} · ${finding.code} · (${Math.round(x)}, ${Math.round(y)})`,
    };
  }

  regionTarget(region) {
    if (!region) return null;
    const { x, y } = region.centroid;
    return { x, y, bbox: region.bbox, entityId: region.entityId, label: `${region.entityId} · closed outline · (${Math.round(x)}, ${Math.round(y)})` };
  }

  highlightTarget() {
    const { audit, geometry } = this.drawing;
    if (this.focusedFindingId) return this.findingTarget(audit.findings.find((f) => f.id === this.focusedFindingId));
    if (this.focusedRegionId) return this.regionTarget(geometry.closedRegions.find((r) => r.entityId === this.focusedRegionId));
    return null;
  }

  focusFinding(findingId) {
    if (findingId === null || findingId === "") {
      this.focusedFindingId = null;
      this.focusedRegionId = null;
      this.notify("focus");
      return this.receipt({ focusedFindingId: null, canvas: "cleared" });
    }
    const finding = this.drawing.audit.findings.find((f) => f.id === findingId);
    if (!finding) return refuse("findingId", "No finding has that id in the current audit. Read the state again for current ids.");
    this.focusedFindingId = finding.id;
    this.focusedRegionId = null;
    this.notify("focus");
    return this.receipt({
      focusedFindingId: finding.id,
      canvas: finding.location ? "highlighted" : "no_canvas_position",
      layerHidden: finding.layer !== null && this.hiddenLayers.has(finding.layer),
      finding: compactFinding(finding),
    });
  }

  focusRegion(entityId) {
    const region = this.drawing.geometry.closedRegions.find((r) => r.entityId === entityId);
    if (!region) return refuse("entityId", "No closed outline has that entity id.");
    this.focusedRegionId = region.entityId;
    this.focusedFindingId = null;
    this.notify("focus");
    return this.receipt({ focusedRegionId: region.entityId, region: compactRegion(region) });
  }

  setLayerVisibility(layerName, visible, showAll = false) {
    if (typeof showAll !== "boolean") return refuse("showAll", "showAll must be true or false.");
    if (showAll) {
      if (this.hiddenLayers.size) {
        this.hiddenLayers.clear();
        this.changed("layers");
      }
      return this.receipt({ hiddenLayers: [] });
    }
    if (!this.drawing.geometry.layers.some((l) => l.name === layerName)) {
      return refuse("layerName", "No layer has that name in the current drawing.");
    }
    if (typeof visible !== "boolean") return refuse("visible", "visible must be true or false.");
    if (this.hiddenLayers.has(layerName) === visible) {
      if (visible) this.hiddenLayers.delete(layerName);
      else this.hiddenLayers.add(layerName);
      this.changed("layers");
    }
    return this.receipt({ hiddenLayers: [...this.hiddenLayers].slice(0, 100) });
  }

  runCustomAudit(forbiddenTerms) {
    if (forbiddenTerms === undefined || forbiddenTerms === null) {
      return refuse("forbiddenTerms", "Pass a list of terms; an empty list clears them.");
    }
    const parsed = SnippetTools.parseTerms(forbiddenTerms);
    if (!parsed.ok) return parsed;
    const differs = JSON.stringify(parsed.terms) !== JSON.stringify(this.forbiddenTerms);
    this.forbiddenTerms = parsed.terms;
    const { doc } = this.drawing;
    this.drawing.audit = auditDocument(doc, { forbiddenTerms: this.forbiddenTerms });
    // Finding ids are reassigned by each audit.
    this.focusedFindingId = null;
    if (differs) this.changed("audit");
    else this.notify("audit");
    const findings = sortFindings(this.drawing.audit.findings);
    return this.receipt({
      forbiddenTerms: [...this.forbiddenTerms],
      audit: this.auditSummary(),
      findingsTotal: findings.length,
      findings: findings.slice(0, 20).map(compactFinding),
    });
  }

  setScrubOptions(patch) {
    if (!isPlainObject(patch)) return refuse("scrubOptions", "Pass an object of scrub options.");
    for (const [key, value] of Object.entries(patch)) {
      if (!Object.hasOwn(SCRUB_LABELS, key) || typeof value !== "boolean") {
        return refuse(key, "Unknown scrub option, or a value that is not true or false.");
      }
    }
    const differs = Object.entries(patch).some(([key, value]) => this.scrubOptions[key] !== value);
    if (differs) {
      this.scrubOptions = { ...this.scrubOptions, ...patch };
      this.changed("options");
    }
    return this.receipt({ scrubOptions: { ...this.scrubOptions } });
  }

  // ------------------------------------------------------------ export

  /** What a scrubbed DXF would contain now. Reads the drawing and changes nothing. */
  scrubPreview() {
    if (!this.previewCache) {
      const result = scrubAndWriteDxf(this.drawing.doc, { ...this.scrubOptions, forbiddenTerms: this.forbiddenTerms });
      this.previewCache = { result, reaudit: analyzeDxf(result.dxfText, { forbiddenTerms: this.forbiddenTerms }) };
    }
    return this.previewCache;
  }

  checkExport(details) {
    if (!isPlainObject(details)) return refuse("details", "Pass the export format and the expected version.");
    if (!FORMATS.includes(details.format)) return refuse("format", "format must be \"dxf\" or \"markdown\".");
    if (!this.drawing) return refuse("drawing", "Load a drawing first.");
    if (details.expectedVersion !== this.version) {
      return refuse("expectedVersion", `The page is at version ${this.version}, not ${clip(String(details.expectedVersion), 20)}. The drawing or settings changed; read the state again before exporting.`);
    }
    let actions = ["Write a Markdown audit report of the current drawing. The drawing is not modified."];
    if (details.format === "dxf") {
      const { reaudit, result } = this.scrubPreview();
      if (!reaudit.ok) return refuse("drawing", "The scrubbed output could not be read back, so it was not offered.");
      actions = result.actionsApplied;
    }
    const preview = actions.slice(0, 8).map((a) => clip(a, 160));
    if (actions.length > 8) preview.push(`…and ${actions.length - 8} more.`);
    return {
      ok: true,
      summary: {
        drawingName: clip(this.drawing.name, 160),
        format: details.format,
        errorCount: this.drawing.audit.errorCount,
        warningCount: this.drawing.audit.warningCount,
        expectedVersion: details.expectedVersion,
        actionsPreview: preview,
      },
    };
  }

  prepareExport(details) {
    const check = this.checkExport(details);
    if (!check.ok) return check;
    const { format } = details;
    const base = safeBaseName(this.drawing.name, this.forbiddenTerms);
    let content;
    let reaudit = this.drawing.audit;
    let actionsApplied = check.summary.actionsPreview;
    if (format === "dxf") {
      const preview = this.scrubPreview();
      content = preview.result.dxfText;
      reaudit = preview.reaudit.audit;
      actionsApplied = preview.result.actionsApplied.map((a) => clip(a, 160));
    } else {
      content = formatAuditMarkdown(this.drawing.name, computeGeometry(this.drawing.doc), this.drawing.audit, { forbiddenTerms: this.forbiddenTerms });
    }
    this.exportCount += 1;
    const record = {
      exportId: `X-${String(this.exportCount).padStart(3, "0")}`,
      format,
      fileName: format === "dxf" ? `${base}-scrubbed.dxf` : `${base}-preflight.md`,
      drawingName: clip(this.drawing.name, 160),
      drawingVersion: this.version,
      byteLength: byteLength(content),
      // For Markdown the drawing is unchanged, so these describe the current audit.
      reauditVerdict: reaudit.verdict,
      reauditErrors: reaudit.errorCount,
      actionsApplied: actionsApplied.slice(0, 30),
      sha256: null,
    };
    this.latestExport = record;
    this.latestExportContent = content;
    this.notify("export");
    this.fingerprint(record, content);
    const { sha256, drawingVersion, ...receipt } = record;
    return { ok: true, ...receipt };
  }

  async fingerprint(record, content) {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return;
    const digest = await subtle.digest("SHA-256", new TextEncoder().encode(content));
    record.sha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (this.latestExport === record) this.notify("fingerprint");
  }
}

// ---------------------------------------------------------------- rendering

const byId = (id) => document.getElementById(id);

function el(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "attrs") for (const [k, v] of Object.entries(value)) element.setAttribute(k, v);
    else if (key === "on") for (const [k, v] of Object.entries(value)) element.addEventListener(k, v);
    else element[key] = value;
  }
  element.append(...children);
  return element;
}

const formatter = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const fmt = (value) => formatter.format(value);
// Coordinates carry no thousands separators, so "(1600, 1300)" reads as two numbers.
const coordinate = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2, useGrouping: false });
const plural = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const TABS = ["audit", "quantities", "export"];

class PageView {
  constructor(page) {
    this.page = page;
    this.canvas = new DrawingView(byId("cad-svg"), (percent) => {
      byId("zoom-level").textContent = `${percent}%`;
    });
    this.blobUrl = null;
    this.blobFor = null;
    // The drawing the latest DXF export was made from, and whether the canvas shows that export.
    this.exportSource = null;
    this.showingScrubbed = false;
    this.bind();
    this.update("drawing");
  }

  message(text) {
    const box = byId("page-message");
    box.textContent = text;
    box.hidden = !text;
  }

  /** Shows a refusal from an operation that the visitor started on the page. */
  report(result) {
    this.message(result.ok ? "" : result.reason);
    return result;
  }

  async openFile(file) {
    if (!file) return;
    if (!/\.dxf$/i.test(file.name)) {
      this.report(this.page.loadCustomDxf(file.name, ""));
      return;
    }
    if (file.size > MAX_FILE_CHARS) {
      this.message("The file is over 10 MB, the limit for in-browser checking.");
      return;
    }
    try {
      this.report(this.page.loadCustomDxf(file.name, await file.text()));
    } catch (error) {
      this.message(`The file could not be read: ${error.message}`);
    }
  }

  bind() {
    const page = this.page;
    for (const button of [["sample-kitchen", 0], ["sample-offshore", 1], ["sample-bath", 2]]) {
      byId(button[0]).addEventListener("click", () => this.report(page.loadSample(SAMPLE_DRAWINGS[button[1]].id)));
    }
    byId("load-file").addEventListener("click", () => byId("file-input").click());
    byId("file-input").addEventListener("change", (event) => {
      this.openFile(event.target.files?.[0]);
      event.target.value = "";
    });
    const zone = byId("canvas-zone");
    zone.addEventListener("dragover", (event) => {
      event.preventDefault();
      zone.dataset.dragging = "true";
    });
    zone.addEventListener("dragleave", () => {
      delete zone.dataset.dragging;
    });
    zone.addEventListener("drop", (event) => {
      event.preventDefault();
      delete zone.dataset.dragging;
      this.openFile(event.dataTransfer?.files?.[0]);
    });
    byId("zoom-out").addEventListener("click", () => this.canvas.zoomBy(1 / 1.3));
    byId("zoom-in").addEventListener("click", () => this.canvas.zoomBy(1.3));
    byId("zoom-level").addEventListener("click", () => this.canvas.resetZoom());
    byId("zoom-fit").addEventListener("click", () => this.canvas.fit());
    byId("view-toggle").addEventListener("click", () => this.showScrubbed(!this.showingScrubbed));
    byId("show-all-layers").addEventListener("click", () => this.report(page.setLayerVisibility(null, true, true)));
    byId("terms-form").addEventListener("submit", (event) => {
      event.preventDefault();
      this.report(page.runCustomAudit(byId("terms-input").value));
    });
    for (const key of Object.keys(SCRUB_LABELS)) {
      byId(`opt-${key}`).addEventListener("change", (event) => this.report(page.setScrubOptions({ [key]: Boolean(event.target.checked) })));
    }
    for (const [id, format] of [["export-dxf", "dxf"], ["export-markdown", "markdown"]]) {
      byId(id).addEventListener("click", () => this.report(page.prepareExport({ format, expectedVersion: page.version })));
    }
    TABS.forEach((name, index) => {
      const tab = byId(`tab-${name}`);
      tab.addEventListener("click", () => this.selectTab(name));
      tab.addEventListener("keydown", (event) => {
        const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
        if (!step) return;
        event.preventDefault();
        const next = TABS[(index + step + TABS.length) % TABS.length];
        this.selectTab(next);
        byId(`tab-${next}`).focus();
      });
    });
    this.selectTab("audit");
    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(() => this.canvas.resize()).observe(byId("cad-svg"));
    }
  }

  selectTab(selected) {
    for (const name of TABS) {
      const tab = byId(`tab-${name}`);
      tab.setAttribute("aria-selected", String(name === selected));
      tab.setAttribute("tabindex", name === selected ? "0" : "-1");
      byId(`panel-${name}`).hidden = name !== selected;
    }
  }

  /** Draws the scrubbed export or the original on the canvas. The page state does not change. */
  showScrubbed(on) {
    const { page } = this;
    let shown = page.drawing;
    if (on) {
      const analysis = analyzeDxf(page.latestExportContent, { forbiddenTerms: page.forbiddenTerms });
      if (!analysis.ok) return;
      shown = analysis;
    }
    this.showingScrubbed = on;
    this.canvas.setDrawing(shown.doc, shown.geometry);
    this.canvas.setHiddenLayers(page.hiddenLayers);
    // Finding positions belong to the original, so the scrubbed copy has no highlight.
    this.canvas.setHighlight(on ? null : page.highlightTarget());
    this.renderHeading();
    this.renderViewSwitch();
  }

  renderViewSwitch() {
    const record = this.page.latestExport;
    const available = record?.format === "dxf" && this.exportSource === this.page.drawing;
    byId("view-switch").hidden = !available;
    byId("view-state").textContent = this.showingScrubbed ? `Viewing: Scrubbed ${record.exportId}` : "Viewing: Original";
    byId("view-toggle").textContent = this.showingScrubbed ? "Show Original" : "Preview Scrubbed";
  }

  update(change) {
    if (change === "export" && this.page.latestExport.format === "dxf") this.exportSource = this.page.drawing;
    // A highlight, a new audit or a new export brings the original back first.
    if (this.showingScrubbed && ["focus", "audit", "export"].includes(change)) this.showScrubbed(false);
    if (change === "drawing") {
      this.showingScrubbed = false;
      this.canvas.setDrawing(this.page.drawing.doc, this.page.drawing.geometry);
      this.message("");
      this.renderSamples();
    }
    if (change === "drawing" || change === "layers") {
      this.canvas.setHiddenLayers(this.page.hiddenLayers);
      this.renderLayerBar();
    }
    if (change === "drawing" || change === "focus" || change === "audit") {
      this.canvas.setHighlight(this.page.highlightTarget(), { center: change === "focus" });
    }
    if (change === "focus" && (this.page.focusedFindingId || this.page.focusedRegionId)) {
      this.selectTab(this.page.focusedFindingId ? "audit" : "quantities");
    }
    this.renderHeading();
    if (["drawing", "focus", "audit", "layers"].includes(change)) {
      this.renderAudit();
      this.renderQuantities();
    }
    if (change !== "fingerprint") this.renderPreview();
    this.renderExport();
    this.renderViewSwitch();
  }

  renderSamples() {
    const active = this.page.drawing.sampleId;
    ["sample-kitchen", "sample-offshore", "sample-bath"].forEach((id, i) => {
      byId(id).setAttribute("aria-pressed", String(SAMPLE_DRAWINGS[i].id === active));
    });
  }

  renderHeading() {
    const { drawing, version } = this.page;
    const { bbox, units } = drawing.geometry;
    byId("drawing-name").textContent = drawing.name;
    byId("drawing-version").textContent = `v${version} · ${drawing.source === "sample" ? "built-in sample" : "local file"}`;
    byId("drawing-units").textContent = units.name;
    byId("drawing-extents").textContent = bbox ? `${fmt(bbox.width)} × ${fmt(bbox.height)} ${units.symbol}` : "no extents";
    const notes = [];
    if (this.canvas.truncated) notes.push("Canvas shows the first 20,000 entities; the audit covers all of them.");
    if (drawing.doc.entities.some((e) => e.vertices?.some((v) => v.bulge !== 0))) notes.push("Curved polyline segments are drawn and measured as straight chords.");
    byId("canvas-note").textContent = notes.join(" ");
  }

  renderLayerBar() {
    const { page } = this;
    byId("layer-list").replaceChildren(...page.drawing.geometry.layers.map((layer, index) => {
      const box = el("input", { type: "checkbox", checked: !page.hiddenLayers.has(layer.name) });
      box.addEventListener("change", () => this.report(page.setLayerVisibility(layer.name, Boolean(box.checked))));
      const swatch = el("span", { className: "swatch", attrs: { "aria-hidden": "true" } });
      swatch.style.background = layerColor(layer.name, index);
      const orphan = !layer.declared && layer.name !== "0";
      return el("label", { className: "layer-chip" }, box, swatch,
        el("span", { className: "mono", textContent: layer.name }),
        el("span", { className: "count mono", textContent: String(layer.entityCount) }),
        ...(orphan ? [el("span", { className: "tag tag-block", textContent: "undeclared" })] : []));
    }));
    byId("show-all-layers").disabled = page.hiddenLayers.size === 0;
  }

  renderAudit() {
    const { page } = this;
    const { audit, geometry } = page.drawing;
    const verdict = byId("verdict");
    verdict.textContent = audit.verdict;
    verdict.dataset.verdict = audit.verdict;
    byId("count-errors").textContent = String(audit.errorCount);
    byId("count-warnings").textContent = String(audit.warningCount);
    byId("count-info").textContent = String(audit.infoCount);
    byId("count-entities").textContent = String(geometry.totalEntities);
    const findings = sortFindings(audit.findings);
    const rows = findings.slice(0, MAX_LIST_ROWS).map((f) => {
      const open = f.id === page.focusedFindingId;
      const where = [
        f.layer === null ? null : `layer ${f.layer}`,
        f.location ? `(${coordinate.format(f.location.x)}, ${coordinate.format(f.location.y)})` : "no canvas position",
        f.lineNumber === null ? null : `DXF line ${f.lineNumber}`,
      ].filter(Boolean).join(" · ");
      const button = el("button", {
        type: "button",
        className: "finding",
        attrs: { "aria-pressed": String(open) },
        on: { click: () => this.report(page.focusFinding(open ? null : f.id)) },
      },
      el("span", { className: "finding-head" },
        el("span", { className: "mono finding-id", textContent: f.id }),
        el("span", { className: "mono finding-code", textContent: f.code }),
        el("span", { className: `tag tag-${f.severity === "error" ? "block" : f.severity === "warning" ? "warn" : "info"}`, textContent: f.severity })),
      el("span", { className: "finding-title", textContent: f.title }),
      el("span", { className: "finding-where mono", textContent: where }),
      ...(open ? [
        el("span", { className: "finding-detail", textContent: f.detail }),
        el("span", { className: "finding-fix", textContent: `Fix: ${f.fixHint}` }),
      ] : []));
      return el("li", {}, button);
    });
    if (findings.length > MAX_LIST_ROWS) {
      rows.push(el("li", { className: "more", textContent: `${findings.length - MAX_LIST_ROWS} more findings are in the exported report.` }));
    }
    byId("finding-list").replaceChildren(...rows);
  }

  renderQuantities() {
    const { page } = this;
    const { geometry } = page.drawing;
    const s = geometry.units.symbol;
    byId("length-head").textContent = `Total Length (${s})`;
    byId("area-head").textContent = `Closed Loop Sum (${s}²)`;
    byId("layer-rows").replaceChildren(...geometry.layers.slice(0, MAX_LIST_ROWS).map((layer) => {
      const orphan = !layer.declared && layer.name !== "0";
      const status = orphan ? "undeclared" : layer.declared ? "declared" : "default";
      return el("tr", {},
        el("th", { className: "mono", textContent: layer.name, attrs: { scope: "row" } }),
        el("td", { className: orphan ? "status-block" : "", textContent: page.hiddenLayers.has(layer.name) ? `${status}, hidden` : status }),
        el("td", { className: "num", textContent: String(layer.entityCount) }),
        el("td", { className: "num", textContent: fmt(layer.totalLength) }),
        el("td", { className: "num", textContent: fmt(layer.closedArea) }));
    }));
    const regions = geometry.closedRegions.slice(0, MAX_LIST_ROWS).map((r) =>
      el("tr", { className: r.entityId === page.focusedRegionId ? "selected" : "" },
        el("th", { attrs: { scope: "row" } }, el("button", {
          type: "button",
          className: "link-button mono",
          textContent: r.entityId,
          attrs: { "aria-pressed": String(r.entityId === page.focusedRegionId), "aria-label": `Show closed outline ${r.entityId} on the drawing` },
          on: { click: () => this.report(page.focusRegion(r.entityId)) },
        })),
        el("td", { className: "mono", textContent: r.layer }),
        el("td", { className: "num", textContent: fmt(r.area) }),
        el("td", { className: "num", textContent: fmt(r.perimeter) })));
    byId("region-area-head").textContent = `Area (${s}²)`;
    byId("region-perimeter-head").textContent = `Perimeter (${s})`;
    byId("region-rows").replaceChildren(...regions);
    byId("region-empty").hidden = regions.length > 0;
  }

  renderPreview() {
    const { page } = this;
    for (const key of Object.keys(SCRUB_LABELS)) byId(`opt-${key}`).checked = page.scrubOptions[key];
    const { result, reaudit } = page.scrubPreview();
    const actions = result.actionsApplied;
    byId("preview-summary").textContent = reaudit.ok
      ? `Scrubbed DXF would re-audit as ${reaudit.audit.verdict}: ${plural(reaudit.audit.errorCount, "error")}, ${plural(reaudit.audit.warningCount, "warning")}. Planned changes and notes: ${actions.length}.`
      : "The scrubbed output cannot be read back with these options.";
    const items = actions.slice(0, 12).map((a) => el("li", { textContent: a }));
    if (actions.length > 12) items.push(el("li", { textContent: `…and ${actions.length - 12} more.` }));
    byId("preview-actions").replaceChildren(...items);
  }

  renderExport() {
    const record = this.page.latestExport;
    byId("export-result").hidden = !record;
    if (!record) return;
    if (this.blobFor !== record.exportId) {
      if (this.blobUrl) URL.revokeObjectURL(this.blobUrl);
      const type = record.format === "dxf" ? "application/dxf" : "text/markdown;charset=utf-8";
      this.blobUrl = URL.createObjectURL(new Blob([this.page.latestExportContent], { type }));
      this.blobFor = record.exportId;
    }
    const stale = record.drawingVersion !== this.page.version;
    byId("export-title").textContent = `${record.exportId} · ${record.format === "dxf" ? "Scrubbed DXF" : "Audit report"} from ${record.drawingName} (v${record.drawingVersion})`;
    byId("export-meta").textContent = `${fmt(record.byteLength)} bytes · ${record.sha256 ? `SHA-256 ${record.sha256.slice(0, 12)}` : `${fmt(this.page.latestExportContent.length)} characters`}`;
    byId("export-verdict").textContent = `${record.format === "dxf" ? "Re-audit of the output" : "Current audit (drawing unchanged)"}: ${record.reauditVerdict}, ${plural(record.reauditErrors, "error")}.`;
    byId("export-stale").hidden = !stale;
    const link = byId("export-link");
    link.textContent = `Download ${record.fileName}`;
    link.setAttribute("href", this.blobUrl);
    link.setAttribute("download", record.fileName);
    byId("export-actions").replaceChildren(...record.actionsApplied.map((a) => el("li", { textContent: a })));
  }
}

export class App {
  static page = new PreflightPage();

  static auditSnippet(dxfText, forbiddenTerms) {
    return App.page.auditSnippet(dxfText, forbiddenTerms);
  }

  static measureSnippet(dxfText) {
    return App.page.measureSnippet(dxfText);
  }

  static mount() {
    App.page.view = new PageView(App.page);
  }
}

if (typeof document !== "undefined") App.mount();
