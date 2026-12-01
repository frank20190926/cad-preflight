import test from 'node:test';
import assert from 'node:assert/strict';

import {
  UNITS_MAP, parseDxf, entityBbox, entityLength, polylineArea, computeGeometry,
  auditDocument, scrubAndWriteDxf, analyzeDxf, formatAuditMarkdown,
} from '../dxf-engine.js';
import { SAMPLE_DRAWINGS } from '../sample-drawings.js';

const near = (actual, expected, label = '') =>
  assert.ok(Math.abs(actual - expected) < 1e-4, `${label} expected ${expected}, got ${actual}`);

const sample = (id) => SAMPLE_DRAWINGS.find((s) => s.id === id);
const analyze = (id, options) => {
  const result = analyzeDxf(sample(id).dxfText, options);
  assert.ok(result.ok, JSON.stringify(result.error));
  return result;
};
const codes = (audit) => audit.findings.map((f) => f.code);

const dxf = (...pairs) => pairs.map(([c, v]) => `${c}\n${v}`).join('\n') + '\n';
const wrap = (entityPairs, header = [[9, '$INSUNITS'], [70, 4]]) => dxf(
  [0, 'SECTION'], [2, 'HEADER'], ...header, [0, 'ENDSEC'],
  [0, 'SECTION'], [2, 'ENTITIES'], ...entityPairs, [0, 'ENDSEC'], [0, 'EOF'],
);

function checkExtents(geometry, minX, minY, maxX, maxY) {
  near(geometry.bbox.minX, minX, 'minX');
  near(geometry.bbox.minY, minY, 'minY');
  near(geometry.bbox.maxX, maxX, 'maxX');
  near(geometry.bbox.maxY, maxY, 'maxY');
  near(geometry.bbox.width, maxX - minX, 'width');
  near(geometry.bbox.height, maxY - minY, 'height');
}

const layerOf = (geometry, name) => geometry.layers.find((l) => l.name === name);

test('every sample parses and matches its expected verdict', () => {
  assert.equal(SAMPLE_DRAWINGS.length, 3);
  for (const item of SAMPLE_DRAWINGS) {
    assert.equal(analyze(item.id).audit.verdict, item.expectedVerdict, item.id);
  }
});

test('kitchen quantities match hand calculation', () => {
  const { geometry } = analyze('sydney-kitchen-remodel');
  checkExtents(geometry, -520, -760, 3710, 4310);
  const wall = layerOf(geometry, 'A-WALL');
  near(wall.closedArea, 649000 + 860200);
  near(wall.totalLength, 12020 + 15860);
  near(layerOf(geometry, 'A-CASE').closedArea, 600 * 3300 + 2400 * 600);
  near(layerOf(geometry, 'A-GLAZ').totalLength, 4500);
  near(layerOf(geometry, 'A-DOOR').totalLength, 820 + (820 * Math.PI) / 2);
  // The open island is excluded from areas.
  near(layerOf(geometry, 'A-CASE-ISLD').closedArea, 0);
  near(layerOf(geometry, 'A-CASE-ISLD').totalLength, 900 + 1400 + 900 + 1399.35);
  assert.equal(geometry.totals.orphanLayerCount, 1);
  assert.equal(geometry.totals.declaredLayerCount, 9);
  assert.equal(geometry.units.symbol, 'mm');
});

test('offshore quantities match hand calculation', () => {
  const { geometry } = analyze('offshore-deck-layout');
  checkExtents(geometry, 0, 0, 18000, 12000);
  near(layerOf(geometry, 'S-DECK').closedArea, 216000000);
  near(layerOf(geometry, 'S-RAIL').closedArea, 17700 * 11700);
  near(layerOf(geometry, 'S-RAIL').totalLength, 58800);
  near(layerOf(geometry, 'M-EQPT-FDN').closedArea, 3360000 * 2 + 13200000 + 5400000 + 9900000);
  near(layerOf(geometry, 'M-EQPT-PED').totalLength, 2 * Math.PI * (350 * 2 + 600 * 2));
  near(layerOf(geometry, 'M-CRANE').totalLength,
    2 * Math.PI * 1050 + 2500 * 1.5 * Math.PI + 2 * Math.hypot(1767.767, 1767.767));
  near(geometry.totals.totalClosedArea, 216000000 + 207090000 + 35220000 + 16800 * 1200);
  assert.equal(geometry.closedRegions.length, 8);
  near(geometry.closedRegions[0].centroid.x, 9000);
  near(geometry.closedRegions[0].centroid.y, 6000);
  near(geometry.closedRegions[0].perimeter, 60000);
});

test('bathroom quantities match hand calculation', () => {
  const { geometry } = analyze('compact-bath-renovation');
  checkExtents(geometry, -100, -100, 2900, 2300);
  near(layerOf(geometry, 'A-WALL').closedArea, 3000 * 2400 - 2800 * 2200 - 820 * 100);
  near(layerOf(geometry, 'A-SHFT').closedArea, 350 * 350);
  near(layerOf(geometry, 'A-GLAZ').totalLength, 930 + 680);
  near(layerOf(geometry, 'A-CASE').closedArea, 900 * 450);
  near(geometry.totals.totalClosedArea, 958000 + 810000 + 405000 + 96000 + 122500);
  assert.equal(geometry.units.code, 0);
});

test('kitchen defects are found and locatable', () => {
  const { audit } = analyze('sydney-kitchen-remodel');
  for (const code of ['PRIVACY_HEADER', 'PRIVACY_TEXT', 'DEGENERATE_LINE', 'ORPHAN_LAYER', 'NEAR_CLOSED_POLYLINE']) {
    assert.ok(codes(audit).includes(code), code);
  }
  assert.equal(audit.errorCount, 4);
  assert.equal(audit.warningCount, 1);
  assert.equal(audit.infoCount, 1);
  for (const f of audit.findings.filter((x) => !['PRIVACY_HEADER', 'UNITS_DECLARED'].includes(x.code))) {
    assert.ok(f.entityId && f.location?.bbox && f.lineNumber, f.code);
  }
  const gap = audit.findings.find((f) => f.code === 'NEAR_CLOSED_POLYLINE');
  near(gap.gapMm, 0.65);
  near(gap.location.x, 1600);
  near(gap.location.y, 1300.325);
  assert.deepEqual(audit.findings.map((f) => f.id), ['F-01', 'F-02', 'F-03', 'F-04', 'F-05', 'F-06']);
  const flagged = analyze('sydney-kitchen-remodel', { forbiddenTerms: ['FRANK'] }).audit;
  assert.equal(codes(flagged).filter((c) => c === 'PRIVACY_HEADER').length, 2);
});

test('offshore sample is clean and bathroom defects are found', () => {
  const clean = analyze('offshore-deck-layout').audit;
  assert.equal(clean.verdict, 'PASS');
  assert.equal(clean.errorCount, 0);
  assert.equal(clean.warningCount, 0);
  const bath = analyze('compact-bath-renovation').audit;
  for (const code of ['ORPHAN_LAYER', 'DEGENERATE_ARC', 'MISSING_UNITS']) {
    assert.ok(codes(bath).includes(code), code);
  }
  assert.equal(bath.errorCount, 2);
});

test('arc bbox includes swept quadrant extremes', () => {
  const box = (startAngle, endAngle) =>
    entityBbox({ type: 'ARC', cx: 10, cy: 20, radius: 100, startAngle, endAngle });
  const s = 100 * Math.sin(Math.PI / 4);
  const check = (b, minX, minY, maxX, maxY) => {
    near(b.minX, minX);
    near(b.minY, minY);
    near(b.maxX, maxX);
    near(b.maxY, maxY);
  };
  check(box(45, 135), 10 - s, 20 + s, 10 + s, 120);
  check(box(135, 225), -90, 20 - s, 10 - s, 20 + s);
  check(box(225, 315), 10 - s, -80, 10 + s, 20 - s);
  check(box(315, 45), 10 + s, 20 - s, 110, 20 + s);
  check(box(45, 315), -90, -80, 10 + s, 120);
  check(box(0, 360), -90, -80, 110, 120);
  check(box(-90, 0), 10, -80, 110, 20);
  near(entityLength({ type: 'ARC', radius: 100, startAngle: 315, endAngle: 45 }), 50 * Math.PI);
});

test('polylineArea handles closed, near-closed, open and bulged outlines', () => {
  const vertices = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0.5]].map(([x, y]) => ({ x, y, bulge: 0 }));
  const entity = { type: 'LWPOLYLINE', closed: false, vertices };
  assert.ok(polylineArea(entity) > 99);
  assert.equal(polylineArea(entity, 0.1), null);
  assert.equal(polylineArea({ ...entity, vertices: vertices.map((v) => ({ ...v, bulge: 1 })) }), null);
  assert.equal(UNITS_MAP[1].mmFactor, 25.4);
});

test('parser tolerates BOM, CRLF, padded codes and trailing blank lines', () => {
  const base = sample('offshore-deck-layout').dxfText;
  const noisy = `\uFEFF${base.split('\n').map((l, i) => (i % 2 === 0 && l ? `  ${l} ` : l)).join('\r\n')}\r\n\r\n`;
  const a = parseDxf(base);
  const b = parseDxf(noisy);
  assert.ok(b.ok, JSON.stringify(b.error));
  assert.deepEqual(computeGeometry(b.doc), computeGeometry(a.doc));
  assert.equal(a.doc.entities[0].id, 'E-001');
});

test('handle, color, bulge, MTEXT, INSERT and unknown entities are modeled', () => {
  const parsed = parseDxf(wrap([
    [0, 'LWPOLYLINE'], [5, '2A'], [8, '0'], [62, 3], [70, 1], [10, 0], [20, 0], [42, 0.5], [10, 5], [20, 0],
    [0, 'MTEXT'], [8, '0'], [10, 1], [20, 2], [40, 3], [3, 'mail me: a.b@'], [1, 'example.org'],
    [0, 'INSERT'], [8, '0'], [2, 'C:\\Users\\someone\\door'], [10, 0], [20, 0],
    [0, 'SPLINE'], [8, '0'],
  ]));
  assert.ok(parsed.ok);
  const [pline, mtext, , spline] = parsed.doc.entities;
  assert.equal(pline.handle, '2A');
  assert.equal(pline.color, 3);
  assert.equal(pline.vertices[0].bulge, 0.5);
  assert.equal(mtext.content, 'mail me: a.b@example.org');
  assert.equal(spline.type, 'UNKNOWN');
  assert.equal(spline.rawType, 'SPLINE');
  const found = codes(auditDocument(parsed.doc));
  for (const code of ['PRIVACY_MTEXT', 'PRIVACY_BLOCK', 'UNSUPPORTED_ENTITY']) assert.ok(found.includes(code), code);
  const scrubbed = scrubAndWriteDxf(parsed.doc);
  assert.ok(scrubbed.removedEntityIds.includes('E-004'));
  const again = analyzeDxf(scrubbed.dxfText);
  assert.equal(again.audit.errorCount, 0);
  assert.equal(again.doc.entities[0].vertices[0].bulge, 0.5);
});

test('degenerate geometry, spacing notes and unit-aware gaps', () => {
  const parsed = parseDxf(wrap([
    [0, 'CIRCLE'], [10, 0], [20, 0], [40, 0],
    [0, 'ARC'], [10, 0], [20, 0], [40, 5], [50, 30], [51, 30],
    [0, 'LWPOLYLINE'], [10, 1], [20, 1],
    [0, 'LWPOLYLINE'], [10, 1], [20, 1], [10, 1], [20, 1], [10, 1], [20, 1],
    [0, 'TEXT'], [10, 0], [20, 0], [1, 'BARS 4@900 AND 12@150.5'],
    [0, 'LWPOLYLINE'], [10, 0], [20, 0], [10, 1], [20, 0], [10, 1], [20, 1], [10, 0], [20, 0.002],
  ], [[9, '$INSUNITS'], [70, 6]]));
  const audit = auditDocument(parsed.doc);
  assert.equal(audit.errorCount, 4);
  assert.ok(!codes(audit).includes('PRIVACY_TEXT'));
  // 0.002 m = 2 mm: outside the 1 mm default, inside a 3 mm limit.
  assert.ok(!codes(audit).includes('NEAR_CLOSED_POLYLINE'));
  assert.ok(codes(auditDocument(parsed.doc, { nearClosedGapMm: 3 })).includes('NEAR_CLOSED_POLYLINE'));
});

test('scrubbed kitchen re-audits clean without leaking or mutating the source', () => {
  const { doc } = analyze('sydney-kitchen-remodel');
  const before = JSON.stringify(doc);
  const result = scrubAndWriteDxf(doc);
  assert.equal(JSON.stringify(doc), before);
  const again = analyzeDxf(result.dxfText);
  assert.ok(again.ok, JSON.stringify(again.error));
  assert.equal(again.audit.errorCount, 0);
  assert.equal(again.audit.warningCount, 0);
  assert.equal(again.audit.verdict, 'PASS');
  for (const secret of ['/users/', 'frank', 'owner.hooppine@example.com']) {
    assert.ok(!result.dxfText.toLowerCase().includes(secret), secret);
  }
  assert.equal(result.removedEntityIds.length, 1);
  assert.equal(result.modifiedEntityIds.length, 2);
  assert.ok(result.actionsApplied.length >= 5);
});

test('scrub reaches zero errors for bathroom, private names and awkward terms', () => {
  const bath = scrubAndWriteDxf(analyze('compact-bath-renovation').doc);
  assert.equal(analyzeDxf(bath.dxfText).audit.errorCount, 0);
  const parsed = parseDxf(wrap([
    [0, 'LINE'], [8, '/home/someone/layer'], [10, 0], [20, 0], [11, 1], [21, 0],
    [0, 'TEXT'], [8, 'ACME-NOTES'], [10, 0], [20, 0], [1, 'Acme internal'],
  ]));
  const options = { forbiddenTerms: ['acme', 'act', 'layer', '4'] };
  assert.ok(codes(auditDocument(parsed.doc, options)).includes('PRIVACY_LAYER'));
  const result = scrubAndWriteDxf(parsed.doc, options);
  const again = analyzeDxf(result.dxfText, options);
  assert.ok(again.ok, JSON.stringify(again.error));
  assert.equal(again.audit.errorCount, 0);
  assert.equal(again.doc.header.insunits, 4);
});

test('scrub options can be switched off', () => {
  const { doc } = analyze('sydney-kitchen-remodel');
  const result = scrubAndWriteDxf(doc, { removeDegenerate: false, declareOrphanLayers: false, closeNearClosed: false });
  const found = codes(analyzeDxf(result.dxfText).audit);
  for (const code of ['DEGENERATE_LINE', 'ORPHAN_LAYER', 'NEAR_CLOSED_POLYLINE']) assert.ok(found.includes(code), code);
  assert.equal(result.removedEntityIds.length, 0);
});

test('markdown sheet carries evidence without repeating private values', () => {
  const { geometry, audit } = analyze('sydney-kitchen-remodel');
  const markdown = formatAuditMarkdown('kitchen.dxf', geometry, audit, { Revision: 'A' });
  assert.match(markdown, /\| Verdict \| BLOCK \|/);
  assert.match(markdown, /TEMP_REDLINE/);
  assert.match(markdown, /\| Revision \| A \|/);
  assert.doesNotMatch(markdown, /\/Users\/|frank|owner\.hooppine/i);
});

test('malformed input returns a structured error without throwing', () => {
  const cases = {
    empty: '',
    blank: '\n\n  \n',
    badGroupCode: 'abc\nSECTION\n',
    truncatedPair: '0\nSECTION\n2',
    missingEndsec: dxf([0, 'SECTION'], [2, 'ENTITIES'], [0, 'LINE'], [10, 0], [0, 'EOF']),
    borrowedEndsec: dxf([0, 'SECTION'], [2, 'HEADER'], [0, 'SECTION'], [2, 'ENTITIES'], [0, 'ENDSEC']),
    noEntities: dxf([0, 'SECTION'], [2, 'HEADER'], [0, 'ENDSEC'], [0, 'EOF']),
    badCoordinate: wrap([[0, 'LINE'], [10, 'abc']]),
    infiniteCoordinate: wrap([[0, 'CIRCLE'], [10, '1e999']]),
    nanVertex: wrap([[0, 'LWPOLYLINE'], [10, 0], [20, 'NaN']]),
    notString: null,
  };
  for (const [name, input] of Object.entries(cases)) {
    const result = parseDxf(input);
    assert.equal(result.ok, false, name);
    assert.equal(typeof result.error.line, 'number', name);
    assert.ok(result.error.message.length > 0, name);
    assert.equal(analyzeDxf(input).ok, false, name);
  }
  assert.equal(parseDxf(cases.badGroupCode).error.line, 1);
});
