// The actions CADPreflight shares with other agent sites, through its action bridge.
// The bridge loads this module in a hidden frame that has no page, so it imports only
// pure modules. script.js and site-actions.js import SnippetTools from here too, so the
// page and its partners run exactly the same snippet checks.
//
// Nothing here can see a drawing the visitor loaded on the page.
import { analyzeDxf } from "../dxf-engine.js";
import { SAMPLE_DRAWINGS } from "../sample-drawings.js";
// Parsing a page needs the runtime's Trusted Types policy where the site turns them on.
import { trustedHtml } from "../runtime/trusted-types.js";

export const SUPPORTED_ENTITIES = Object.freeze(["LINE", "LWPOLYLINE", "CIRCLE", "ARC", "TEXT", "MTEXT", "INSERT"]);

export const DELIVERY_CHECKS = Object.freeze([
  Object.freeze({ category: "privacy", severity: "error", checks: "User directory paths, email addresses and visitor-supplied forbidden terms in the header, layer names, TEXT, MTEXT and block names." }),
  Object.freeze({ category: "geometry", severity: "error", checks: "Zero-length lines and polylines, zero-radius circles and arcs, zero-sweep arcs." }),
  Object.freeze({ category: "layers", severity: "error", checks: "Entities on layers that are missing from the LAYER table." }),
  Object.freeze({ category: "units", severity: "warning", checks: "Missing or unrecognised $INSUNITS." }),
  Object.freeze({ category: "closure", severity: "warning", checks: "Polylines with the closed flag off and an endpoint gap of at most 1 mm." }),
  Object.freeze({ category: "coverage", severity: "warning", checks: "Entity types that are not modeled, so they are not checked." }),
]);

export const AREA_NOTE = "Closed loop totals sum individual closed polylines without deducting overlaps; do not treat as net floor area.";

/** JSON size limit for every result an agent receives from this site. */
export const RESULT_LIMIT_BYTES = 38000;

export const clip = (value, max = 160) => {
  if (typeof value !== "string") return value;
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

const round = (value) => (Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null);

export const roundBox = (box) => (box ? {
  minX: round(box.minX), minY: round(box.minY), maxX: round(box.maxX), maxY: round(box.maxY),
  width: round(box.width), height: round(box.height),
} : null);

export const publicUnits = (units) => ({ code: units.code, name: units.name, symbol: units.symbol });

const SEVERITY_RANK = { error: 0, warning: 1, info: 2 };

/** Findings by severity, then by their audit order. */
export const sortFindings = (findings) =>
  findings.map((f, index) => [f, index])
    .sort(([a, i], [b, j]) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || i - j)
    .map(([f]) => f);

export const compactFinding = (f) => ({
  id: f.id,
  code: f.code,
  severity: f.severity,
  category: f.category,
  entityId: f.entityId,
  layer: clip(f.layer, 80),
  line: f.lineNumber,
  x: f.location ? round(f.location.x) : null,
  y: f.location ? round(f.location.y) : null,
  ...(f.gapMm === undefined ? {} : { gapMm: round(f.gapMm) }),
  title: f.title,
  detail: clip(f.detail, 200),
  fixHint: clip(f.fixHint, 200),
});

export const compactLayer = (row) => ({
  name: clip(row.name, 80),
  declared: row.declared,
  entityCount: row.entityCount,
  totalLength: round(row.totalLength),
  closedArea: round(row.closedArea),
});

export const compactRegion = (r) => ({
  entityId: r.entityId,
  layer: clip(r.layer, 80),
  area: round(r.area),
  perimeter: round(r.perimeter),
  centroid: { x: round(r.centroid.x), y: round(r.centroid.y) },
});

export const compactTotals = (totals) => ({
  ...totals,
  totalLength: round(totals.totalLength),
  totalClosedArea: round(totals.totalClosedArea),
});

export const byteLength = (text) => new TextEncoder().encode(text).length;

/**
 * Builds a result with at most `caps` list entries and halves the caps until the JSON
 * fits under RESULT_LIMIT_BYTES.
 */
export function fitResult(build, caps) {
  let current = { ...caps };
  let result = build(current);
  while (byteLength(JSON.stringify(result)) > RESULT_LIMIT_BYTES && Object.values(current).some((n) => n > 1)) {
    current = Object.fromEntries(Object.entries(current).map(([k, n]) => [k, Math.max(1, Math.floor(n / 2))]));
    result = build(current);
  }
  return result;
}

const refuse = (field, reason) => ({ ok: false, reason, field });

/** Read-only checks on ASCII DXF text that a caller passes in. */
export class SnippetTools {
  /** Longest DXF text, in characters, that one tool call accepts. */
  static MAX_CHARS = 30000;
  static MAX_TERMS = 20;
  static MAX_TERM_CHARS = 80;

  /** Accepts an array or a comma-separated string; returns {ok, terms} or a refusal. */
  static parseTerms(value) {
    if (value === undefined || value === null) return { ok: true, terms: [] };
    const list = typeof value === "string" ? value.split(",") : value;
    if (!Array.isArray(list) || list.some((t) => typeof t !== "string")) {
      return refuse("forbiddenTerms", "Forbidden terms must be a list of strings or one comma-separated string.");
    }
    const terms = [...new Set(list.map((t) => t.trim()).filter(Boolean))];
    if (terms.length > SnippetTools.MAX_TERMS) {
      return refuse("forbiddenTerms", `Use at most ${SnippetTools.MAX_TERMS} forbidden terms.`);
    }
    if (terms.some((t) => t.length > SnippetTools.MAX_TERM_CHARS)) {
      return refuse("forbiddenTerms", `Each forbidden term can have at most ${SnippetTools.MAX_TERM_CHARS} characters.`);
    }
    return { ok: true, terms };
  }

  static analyze(dxfText, forbiddenTerms) {
    if (typeof dxfText !== "string" || !dxfText.trim()) {
      return refuse("dxfText", "Pass the text of an ASCII DXF file.");
    }
    if (dxfText.length > SnippetTools.MAX_CHARS) {
      return refuse("dxfText", `The snippet is longer than ${SnippetTools.MAX_CHARS} characters. Load the whole file on the CADPreflight page instead.`);
    }
    const parsed = SnippetTools.parseTerms(forbiddenTerms);
    if (!parsed.ok) return parsed;
    const analysis = analyzeDxf(dxfText, { forbiddenTerms: parsed.terms });
    if (!analysis.ok) {
      return refuse("dxfText", clip(`Not a readable ASCII DXF (line ${analysis.error.line}): ${analysis.error.message}`, 200));
    }
    return analysis;
  }

  static audit(dxfText, forbiddenTerms) {
    const analysis = SnippetTools.analyze(dxfText, forbiddenTerms);
    if (!analysis.ok) return analysis;
    const { audit, geometry } = analysis;
    const findings = sortFindings(audit.findings);
    return fitResult((caps) => ({
      ok: true,
      verdict: audit.verdict,
      errorCount: audit.errorCount,
      warningCount: audit.warningCount,
      infoCount: audit.infoCount,
      units: publicUnits(geometry.units),
      bbox: roundBox(geometry.bbox),
      entityCount: geometry.totalEntities,
      findingsTotal: findings.length,
      findingsTruncated: findings.length > caps.findings,
      findings: findings.slice(0, caps.findings).map(compactFinding),
    }), { findings: 40 });
  }

  static measure(dxfText) {
    const analysis = SnippetTools.analyze(dxfText);
    if (!analysis.ok) return analysis;
    const { geometry } = analysis;
    return fitResult((caps) => ({
      ok: true,
      units: publicUnits(geometry.units),
      bbox: roundBox(geometry.bbox),
      entityCount: geometry.totalEntities,
      entityCountsByType: Object.fromEntries(Object.entries(geometry.entityCountsByType).slice(0, 12)),
      totals: compactTotals(geometry.totals),
      layersTruncated: geometry.layers.length > caps.layers,
      layers: geometry.layers.slice(0, caps.layers).map(compactLayer),
      closedRegionsTotal: geometry.closedRegions.length,
      closedRegions: geometry.closedRegions.slice(0, caps.regions).map(compactRegion),
      note: AREA_NOTE,
    }), { layers: 40, regions: 40 });
  }
}

const DXF_TEXT_SCHEMA = Object.freeze({
  type: "string",
  minLength: 1,
  maxLength: SnippetTools.MAX_CHARS,
  description: "ASCII DXF text.",
});

/**
 * Shares three reads with every site: the public catalog, a snippet audit and a snippet
 * take-off. None of them touches the page or a visitor's drawing.
 */
class BridgeActions {
  /** All three reads return only public data or results about the caller's own text. */
  static EVERY_SITE = ["*"];

  static PAGE = new URL("../index.html", import.meta.url).href;

  static registerActions(actions) {
    actions.register(BridgeActions.readStateAction());
    actions.register({ ...BridgeActions.auditSnippetAction(), ...BridgeActions.shared() });
    actions.register({ ...BridgeActions.measureSnippetAction(), ...BridgeActions.shared() });
  }

  static shared() {
    return { availability: "bridge", callerOrigins: BridgeActions.EVERY_SITE };
  }

  /** The name, schema and function the page's own tool uses too (site-actions.js). */
  static auditSnippetAction() {
    return {
      name: "audit_dxf_snippet",
      description: "Run the delivery audit on ASCII DXF text you pass in. Never reads or changes the canvas.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["dxfText"],
        properties: {
          dxfText: DXF_TEXT_SCHEMA,
          forbiddenTerms: {
            type: "array",
            maxItems: SnippetTools.MAX_TERMS,
            items: { type: "string", maxLength: SnippetTools.MAX_TERM_CHARS },
          },
        },
      },
      execute: BridgeActions.auditSnippet,
    };
  }

  static measureSnippetAction() {
    return {
      name: "measure_dxf_quantities",
      description: "Layer lengths and closed outline areas of ASCII DXF text you pass in. Never reads or changes the canvas.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["dxfText"],
        properties: { dxfText: DXF_TEXT_SCHEMA },
      },
      execute: BridgeActions.measureSnippet,
    };
  }

  static auditSnippet(args) {
    return SnippetTools.audit(args.dxfText, args.forbiddenTerms);
  }

  static measureSnippet(args) {
    return SnippetTools.measure(args.dxfText);
  }

  static readStateAction() {
    return {
      name: "get_workbench_state",
      description: "Read CADPreflight's public catalog: built-in sample drawings, supported DXF entities, delivery checks and public links. A visitor's own drawing is never included.",
      effect: "read",
      ...BridgeActions.shared(),
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: BridgeActions.readState,
    };
  }

  static async readState() {
    const link = (path) => new URL(`../${path}`, import.meta.url).href;
    return {
      site: "CADPreflight",
      scope: "Public catalog only. This shared read cannot see any drawing a visitor loaded on the page.",
      samples: SAMPLE_DRAWINGS.map(({ id, title, subtitle, discipline, description, expectedVerdict }) =>
        ({ id, title, subtitle, discipline, description, expectedVerdict })),
      supportedEntities: [...SUPPORTED_ENTITIES],
      deliveryChecks: DELIVERY_CHECKS.map((c) => ({ ...c })),
      snippetLimitChars: SnippetTools.MAX_CHARS,
      links: {
        page: link("index.html"),
        manifest: link("agent-manifest.json"),
        network: link("cad_preflight.network.json"),
        networkLinks: link("links.json"),
        discovery: link(".well-known/nsdeploy.json"),
        actionBridge: link("bridge/action-bridge.html"),
      },
      privacyStatement: await BridgeActions.readPrivacyStatement(),
    };
  }

  /** The page's own privacy line, or null where the page cannot be read (as in Node). */
  static async readPrivacyStatement() {
    if (typeof DOMParser === "undefined") return null;
    try {
      const response = await fetch(BridgeActions.PAGE);
      if (!response.ok) return null;
      const page = new DOMParser().parseFromString(trustedHtml(await response.text()), "text/html");
      return page.querySelector("#privacy-note")?.textContent.replace(/\s+/g, " ").trim() || null;
    } catch {
      return null;
    }
  }
}

export const registerActions = BridgeActions.registerActions;
export const auditSnippetAction = BridgeActions.auditSnippetAction;
export const measureSnippetAction = BridgeActions.measureSnippetAction;
