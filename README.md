# CADPreflight

- Live site: https://frank20190926.github.io/cad-preflight/
- Open Agentic Web network URL: `https://frank20190926.github.io/cad-preflight/cad_preflight`

A browser page that checks an ASCII DXF before it is delivered: private data left in the file, degenerate geometry, undeclared layers, missing units, near-closed outlines and entity types it cannot check. It also totals line length and closed outline area by layer, and writes a scrubbed DXF copy or a Markdown report.

The page works without an AI key. An optional assistant (BYOK) uses the same page functions as the buttons.

## Run locally

Needs Node.js 22 or newer. `SKILL_DIR` is the `skills/agentify-website` folder of [cognizant-ai-labs/agentic-web](https://github.com/cognizant-ai-labs/agentic-web).

```shell
node SKILL_DIR/scripts/serve_site.mjs . --port 8080
```

Open `http://localhost:8080/`. There is no build step for the page and no package to install.

## Layout

| File | Role |
| --- | --- |
| `dxf-engine.js` | DXF parsing, geometry, audit, scrubbed writer, Markdown report. No DOM. |
| `sample-drawings.js` | Three built-in millimetre drawings. |
| `script.js` | `App.page`, the single page state object, and panel rendering. |
| `drawing-view.js` | SVG canvas: Y flip, arcs, zoom, pan, highlight. |
| `site-actions.js` | The 8 `website_*` tools. Each calls an `App.page` method. |
| `site.js`, `chat-follow.js` | Assistant mount, export confirmation dialog, chat scrolling. |
| `bridge/bridge-actions.js` | Shared snippet checks and the 3 reads other sites may call. |
| `cad_preflight.hocon` | Source of truth for the agent network. |
| `runtime/` | Browser runtime from the agentify-website skill, unchanged. |

Every change to the drawing, layer visibility, forbidden terms or scrub options raises `App.page.version`. The assistant's export must pass the version it saw; a stale one is refused before any dialog opens.

## Agents

| Agent | Job | Delegates to |
| --- | --- | --- |
| `preflight_coordinator` | Front agent: reads the page, highlights findings, switches samples and layers, requests exports. | the two specialists |
| `delivery_auditor` | Severity, location and fix order for the six checks. | none |
| `quantity_and_trust_specialist` | Reads quantities; asks TrustDesk to verify a published agent site. | `trustdesk_trustdesk` (partner, behind a consent card) |

The runtime gives every agent all `website_*` tools; which agent changes the page is set by instructions only.

## Tools

| Tool | Effect | Shared with other sites |
| --- | --- | --- |
| `get_workbench_state` | read | yes, public catalog only |
| `load_sample_drawing` | write | no |
| `focus_finding` | write | no |
| `set_layer_visibility` | write | no |
| `run_custom_audit` | write | no |
| `prepare_scrubbed_export` | irreversible (confirmation dialog) | no |
| `audit_dxf_snippet` | read | yes |
| `measure_dxf_quantities` | read | yes |

The three shared reads allow every origin (`"*"`). The two snippet tools accept up to 30,000 characters and see only the text the caller passes in.

## Published artifacts

`agent-manifest.json`, `cad_preflight.network.json`, `links.json`, `agent-mcp.json`, `.well-known/nsdeploy.json`, `.well-known/nsdeploy-agent.json`, `bridge/action-bridge.html`, `bridge/agent-manifest.json`.

All but the manifest and `links.json` are generated. Edit the HOCON or the manifest, then rebuild:

```shell
node SKILL_DIR/scripts/build_network.mjs cad_preflight.hocon --manifest agent-manifest.json
node SKILL_DIR/scripts/build_network.mjs cad_preflight.hocon --manifest agent-manifest.json --check
```

## Tests

```shell
node --test "tests/*.test.mjs"
```

They run the real runtime and page code with a DOM stand-in and a scripted model. They call no LLM provider and do not contact TrustDesk.

## Hosting

Static files. `.well-known/` must be published: on GitHub Pages add an empty `.nojekyll` file at the site root. Other agent sites need `Access-Control-Allow-Origin: *` on the public files.

## Privacy

DXF parsing, geometry and audit run in the browser. If you enable the assistant, your messages and tool results go to the LLM provider you configure. Tool results include file names, layer names, findings, quantities and your forbidden-term list. Finding details do not quote the private values they detect, but the `layer` field keeps the real layer name. A partner site receives the assistant's request only after you agree on the consent card; the instructions limit it to a public site URL, which is not enforced by code.

## Limits

- ASCII DXF only. No binary DWG or binary DXF. Files up to 10 million characters; the canvas draws the first 20,000 entities.
- Only HEADER, the LAYER table and ENTITIES are read. Block definitions and layouts are not checked. `INSERT` is drawn as a cross with the block name.
- Entity types other than LINE, LWPOLYLINE, CIRCLE, ARC, TEXT, MTEXT and INSERT are reported as not checked and left out of the scrubbed copy.
- Curved (bulged) polyline segments are drawn and measured as chords and excluded from areas.
- Closed outline areas are summed one by one; overlaps and holes are not deducted. They are not net floor area.
- Files are read as UTF-8. Text in other code pages (for example GBK) can be garbled, and non-ASCII text in the scrubbed AC1015 output should be checked in the receiving CAD application.
- Scrubbed output is a minimal ASCII DXF. It has not been tested for opening in every CAD application. Keep the original file.
- Privacy checks find user directory paths, email addresses and the terms you enter. Other personal data is not detected.
- This is not an engineering review, structural calculation, certification or price estimate.
- Live BYOK conversations (version-checked export confirmation dialog and cross-origin TrustDesk consent flow) have been verified on the published GitHub Pages site using Google AI Studio's OpenAI-compatible endpoint (`models/gemini-2.5-flash` and `models/gemini-2.5-flash-lite`).
