// Registers CADPreflight's page operations with the agent runtime.
// Only the names in agent-manifest.json actions.agentTools become website_* tools.
// Every action calls the same App.page method the page's own controls use.
import { App } from "./script.js";
import { auditSnippetAction, measureSnippetAction, SnippetTools } from "./bridge/bridge-actions.js";

const object = (properties, required = []) => ({ type: "object", additionalProperties: false, required, properties });

export function registerActions(actions) {
  actions.register({
    name: "get_workbench_state",
    description: "Read the live page: samples, drawing, version, units, findings, layer quantities, closed outlines, hidden layers, forbidden terms, scrub options, latest export, page facts and links. Call it before answering about the drawing, in each turn that needs it.",
    effect: "read",
    inputSchema: object({}),
    execute: () => App.page.getState(),
  });
  actions.register({
    name: "load_sample_drawing",
    description: "Replace the drawing on the canvas with a built-in sample. Call it only when the visitor asks.",
    effect: "write",
    inputSchema: object({ sampleId: { type: "string", enum: App.page.sampleIds() } }, ["sampleId"]),
    execute: (args) => App.page.loadSample(args.sampleId),
  });
  actions.register({
    name: "focus_finding",
    description: "Highlight and zoom to one finding on the canvas. Call it only when the visitor asks to see, show or explain one. Use an id from the current state; empty string clears.",
    effect: "write",
    inputSchema: object({ findingId: { type: "string", maxLength: 20 } }, ["findingId"]),
    execute: (args) => App.page.focusFinding(args.findingId),
  });
  actions.register({
    name: "set_layer_visibility",
    description: "Show or hide a canvas layer, only when the visitor asks. Pass layerName and visible, or showAll true. Hiding does not change the audit or export.",
    effect: "write",
    inputSchema: object({
      layerName: { type: "string", maxLength: 255 },
      visible: { type: "boolean" },
      showAll: { type: "boolean" },
    }),
    execute: (args) => App.page.setLayerVisibility(args.layerName, args.visible, args.showAll ?? false),
  });
  actions.register({
    name: "run_custom_audit",
    description: "Re-audit with the visitor's forbidden terms, only when the visitor asks. Replaces the term list ([] clears). Finding ids may change.",
    effect: "write",
    inputSchema: object({
      forbiddenTerms: {
        type: "array",
        maxItems: SnippetTools.MAX_TERMS,
        items: { type: "string", maxLength: SnippetTools.MAX_TERM_CHARS },
      },
    }, ["forbiddenTerms"]),
    execute: (args) => App.page.runCustomAudit(args.forbiddenTerms),
  });
  actions.register({
    name: "prepare_scrubbed_export",
    description: "Make a downloadable scrubbed DXF or Markdown report with the page's scrub options, only when the visitor asks. First call website_get_workbench_state in this turn for the current version. The browser asks the visitor to confirm; stale versions are refused. The source file is not changed.",
    effect: "irreversible",
    inputSchema: object({
      format: { type: "string", enum: ["dxf", "markdown"] },
      expectedVersion: { type: "integer", minimum: 0 },
    }, ["format", "expectedVersion"]),
    execute: (args) => App.page.prepareExport(args),
  });
  // The same name, schema and checks as the bridge's shared reads.
  actions.register({ ...auditSnippetAction(), execute: (args) => App.page.auditSnippet(args.dxfText, args.forbiddenTerms) });
  actions.register({ ...measureSnippetAction(), execute: (args) => App.page.measureSnippet(args.dxfText) });
}
