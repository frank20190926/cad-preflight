// CADPreflight deterministic DXF engine. Zero dependencies; browsers and Node 22+.
// Audit rules and geometry follow moonbit-dxf-kit. As there, bulged polyline
// segments are measured (length, bbox) as straight chords.

const EPS = 1e-6;
const ANGLE_EPS = 1e-9;

const unit = (name, symbol, mmFactor) => Object.freeze({ name, symbol, mmFactor });

/** AutoCAD $INSUNITS code -> unit name, symbol and millimetres per drawing unit. */
export const UNITS_MAP = Object.freeze({
  0: unit('Unitless', 'units', null),
  1: unit('Inches', 'in', 25.4),
  2: unit('Feet', 'ft', 304.8),
  3: unit('Miles', 'mi', 1609344),
  4: unit('Millimeters', 'mm', 1),
  5: unit('Centimeters', 'cm', 10),
  6: unit('Meters', 'm', 1000),
  7: unit('Kilometers', 'km', 1000000),
  8: unit('Microinches', 'µin', 0.0000254),
  9: unit('Mils', 'mil', 0.0254),
  10: unit('Yards', 'yd', 914.4),
  13: unit('Microns', 'µm', 0.001),
  14: unit('Decimeters', 'dm', 100),
});

function unitsFor(code) {
  const known = UNITS_MAP[code] ?? unit(`Unknown (code ${code})`, 'units', null);
  return { code, ...known };
}

// ---------------------------------------------------------------- parsing

const INT_RE = /^[+-]?\d+$/;
const NUM_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

class DxfError extends Error {
  constructor(line, message) {
    super(message);
    this.line = line;
  }
}

function readPairs(text) {
  const lines = text.replace(/^\uFEFF/, '').split('\n').map((l) => l.replace(/\r+$/, ''));
  let count = lines.length;
  while (count > 0 && lines[count - 1].trim() === '') count -= 1;
  if (count === 0) throw new DxfError(1, 'file is empty');
  const pairs = [];
  for (let i = 0; i < count; i += 2) {
    const codeText = lines[i].trim();
    if (!INT_RE.test(codeText)) {
      throw new DxfError(i + 1, `group code is not an integer: "${codeText.slice(0, 40)}"`);
    }
    if (i + 1 >= lines.length) throw new DxfError(i + 1, 'truncated group code pair');
    const code = Number(codeText);
    // Text values (codes 1 and 3) keep their spaces: MTEXT chunks may split on one.
    const value = code === 1 || code === 3 ? lines[i + 1] : lines[i + 1].trim();
    if (code !== 999) pairs.push({ code, value, line: i + 1 });
  }
  return pairs;
}

const isMarker = (pair, name) => pair.code === 0 && pair.value.toUpperCase() === name;

function sectionEnd(pairs, start, sectionLine, name) {
  for (let i = start; i < pairs.length; i += 1) {
    if (isMarker(pairs[i], 'ENDSEC')) return i;
    if (isMarker(pairs[i], 'SECTION') || isMarker(pairs[i], 'EOF')) break;
  }
  throw new DxfError(sectionLine, `section without ENDSEC (truncated file?): ${name}`);
}

/** Splits pairs[start, end) into records, each opened by a group code 0. */
function splitRecords(pairs, start, end) {
  const records = [];
  for (let i = start; i < end; i += 1) {
    if (pairs[i].code === 0) {
      records.push({ kind: pairs[i].value.toUpperCase(), line: pairs[i].line, body: [] });
    } else if (records.length) {
      records[records.length - 1].body.push(pairs[i]);
    }
  }
  return records;
}

const find = (record, code) => record.body.find((p) => p.code === code);

function toNumber(pair, context) {
  const value = Number(pair.value.trim());
  if (!NUM_RE.test(pair.value.trim()) || !Number.isFinite(value)) {
    throw new DxfError(pair.line + 1, `invalid number for group code ${pair.code} in ${context}: "${pair.value}"`);
  }
  return value;
}

function toInteger(pair, context) {
  if (!INT_RE.test(pair.value.trim())) {
    throw new DxfError(pair.line + 1, `invalid integer for group code ${pair.code} in ${context}: "${pair.value}"`);
  }
  return Number(pair.value);
}

function numberAt(record, code, fallback = 0) {
  const pair = find(record, code);
  return pair ? toNumber(pair, record.kind) : fallback;
}

function intAt(record, code, fallback) {
  const pair = find(record, code);
  return pair ? toInteger(pair, record.kind) : fallback;
}

function parseHeader(pairs, start, end) {
  const variables = [];
  let active = null;
  for (let i = start; i < end; i += 1) {
    const { code, value, line } = pairs[i];
    if (code === 9) {
      active = { name: value, line, pairs: [] };
      variables.push(active);
    } else if (active) {
      active.pairs.push({ code, value, line });
    }
  }
  const first = (name) => variables.find((v) => v.name === name)?.pairs[0];
  const insunits = first('$INSUNITS');
  return {
    insunits: insunits ? toInteger(insunits, '$INSUNITS') : 0,
    acadVer: first('$ACADVER')?.value ?? '',
    lastSavedBy: first('$LASTSAVEDBY')?.value ?? '',
    fingerprintGuid: first('$FINGERPRINTGUID')?.value ?? '',
    projectName: first('$PROJECTNAME')?.value ?? '',
    variables,
  };
}

function parseLayerTables(pairs, start, end) {
  const layers = [];
  let inLayerTable = false;
  for (const record of splitRecords(pairs, start, end)) {
    if (record.kind === 'TABLE') {
      inLayerTable = find(record, 2)?.value.toUpperCase() === 'LAYER';
    } else if (record.kind === 'ENDTAB') {
      inLayerTable = false;
    } else if (inLayerTable && record.kind === 'LAYER') {
      const name = find(record, 2)?.value ?? '';
      if (!name) continue;
      layers.push({
        name,
        color: intAt(record, 62, 0),
        lineType: find(record, 6)?.value ?? 'CONTINUOUS',
        flags: intAt(record, 70, 0),
        lineNumber: record.line,
      });
    }
  }
  return layers;
}

function parseVertices(record) {
  const vertices = [];
  let current = null;
  const flush = () => {
    if (current && current.y !== null) vertices.push(current);
  };
  for (const pair of record.body) {
    if (pair.code === 10) {
      flush();
      current = { x: toNumber(pair, record.kind), y: null, bulge: 0 };
    } else if (pair.code === 20 && current) {
      current.y = toNumber(pair, record.kind);
    } else if (pair.code === 42 && current) {
      current.bulge = toNumber(pair, record.kind);
    }
  }
  flush();
  return vertices;
}

const insertionPoint = (record) => ({ x: numberAt(record, 10), y: numberAt(record, 20) });

const ENTITY_READERS = {
  LINE: (r) => ({
    x1: numberAt(r, 10), y1: numberAt(r, 20), x2: numberAt(r, 11), y2: numberAt(r, 21),
  }),
  LWPOLYLINE: (r) => ({
    closed: (intAt(r, 70, 0) & 1) !== 0, vertices: parseVertices(r),
  }),
  CIRCLE: (r) => ({ cx: numberAt(r, 10), cy: numberAt(r, 20), radius: numberAt(r, 40) }),
  ARC: (r) => ({
    cx: numberAt(r, 10), cy: numberAt(r, 20), radius: numberAt(r, 40),
    startAngle: numberAt(r, 50), endAngle: numberAt(r, 51),
  }),
  TEXT: (r) => ({
    ...insertionPoint(r), height: numberAt(r, 40, 1), rotation: numberAt(r, 50),
    content: find(r, 1)?.value ?? '',
  }),
  MTEXT: (r) => ({
    ...insertionPoint(r), height: numberAt(r, 40, 1), rotation: numberAt(r, 50),
    content: r.body.filter((p) => p.code === 1 || p.code === 3).map((p) => p.value).join(''),
  }),
  INSERT: (r) => ({
    blockName: find(r, 2)?.value ?? '', ...insertionPoint(r),
    scaleX: numberAt(r, 41, 1), scaleY: numberAt(r, 42, 1), rotation: numberAt(r, 50),
  }),
};

function parseEntities(pairs, start, end) {
  const records = splitRecords(pairs, start, end).filter((r) => r.kind !== 'SEQEND');
  return records.map((record, index) => {
    const known = Object.hasOwn(ENTITY_READERS, record.kind);
    const entity = {
      id: `E-${String(index + 1).padStart(3, '0')}`,
      type: known ? record.kind : 'UNKNOWN',
      layer: find(record, 8)?.value || '0',
      lineNumber: record.line,
    };
    const handle = find(record, 5)?.value;
    if (handle) entity.handle = handle;
    if (!known) return { ...entity, rawType: record.kind };
    const color = intAt(record, 62, undefined);
    if (color !== undefined) entity.color = color;
    return { ...entity, ...ENTITY_READERS[record.kind](record) };
  });
}

/** Parses ASCII DXF text: HEADER, the LAYER table and ENTITIES. Never throws. */
export function parseDxf(text) {
  try {
    if (typeof text !== 'string') throw new DxfError(1, 'input is not a string');
    const pairs = readPairs(text);
    let header = parseHeader(pairs, 0, 0);
    const layers = [];
    let entities = null;
    for (let i = 0; i < pairs.length; i += 1) {
      if (!isMarker(pairs[i], 'SECTION')) continue;
      const nameValid = pairs[i + 1]?.code === 2;
      if (!nameValid) throw new DxfError(pairs[i].line, 'SECTION without a name');
      const name = pairs[i + 1].value.toUpperCase();
      const start = i + 2;
      const end = sectionEnd(pairs, start, pairs[i].line, name);
      if (name === 'HEADER') header = parseHeader(pairs, start, end);
      else if (name === 'TABLES') layers.push(...parseLayerTables(pairs, start, end));
      else if (name === 'ENTITIES') entities = (entities ?? []).concat(parseEntities(pairs, start, end));
      i = end;
    }
    const rawLineCount = text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
    if (entities === null) throw new DxfError(rawLineCount, 'missing ENTITIES section');
    return { ok: true, doc: { header, layers, entities, rawLineCount } };
  } catch (error) {
    if (!(error instanceof DxfError)) {
      return { ok: false, error: { line: 0, message: `parse failed: ${error.message}` } };
    }
    return { ok: false, error: { line: error.line, message: error.message } };
  }
}

// ---------------------------------------------------------------- geometry

const distance = (x1, y1, x2, y2) => Math.hypot(x2 - x1, y2 - y1);

function normalizeAngle(angle) {
  const result = angle % 360;
  return result < 0 ? (result + 360) % 360 : result;
}

function arcSweep(startAngle, endAngle) {
  let sweep = normalizeAngle(endAngle) - normalizeAngle(startAngle);
  if (sweep < 0) sweep += 360;
  return sweep === 0 && endAngle !== startAngle ? 360 : sweep;
}

function arcPoint(entity, angle) {
  const radians = (angle * Math.PI) / 180;
  return {
    x: entity.cx + entity.radius * Math.cos(radians),
    y: entity.cy + entity.radius * Math.sin(radians),
  };
}

function boxOfPoints(points) {
  if (!points.length) return null;
  const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const { x, y } of points) {
    box.minX = Math.min(box.minX, x);
    box.minY = Math.min(box.minY, y);
    box.maxX = Math.max(box.maxX, x);
    box.maxY = Math.max(box.maxY, y);
  }
  return { ...box, width: box.maxX - box.minX, height: box.maxY - box.minY };
}

const corners = (box) => [{ x: box.minX, y: box.minY }, { x: box.maxX, y: box.maxY }];

/** Axis-aligned bbox. TEXT, MTEXT and INSERT contribute only their insertion point. */
export function entityBbox(entity) {
  switch (entity.type) {
    case 'LINE':
      return boxOfPoints([{ x: entity.x1, y: entity.y1 }, { x: entity.x2, y: entity.y2 }]);
    case 'LWPOLYLINE':
      return boxOfPoints(entity.vertices);
    case 'CIRCLE': {
      const { cx, cy, radius } = entity;
      if (radius < 0) return null;
      return boxOfPoints([{ x: cx - radius, y: cy - radius }, { x: cx + radius, y: cy + radius }]);
    }
    case 'ARC': {
      if (entity.radius < 0) return null;
      const sweep = arcSweep(entity.startAngle, entity.endAngle);
      const points = [arcPoint(entity, entity.startAngle), arcPoint(entity, entity.endAngle)];
      for (const cardinal of [0, 90, 180, 270]) {
        if (normalizeAngle(cardinal - entity.startAngle) <= sweep + ANGLE_EPS) {
          points.push(arcPoint(entity, cardinal));
        }
      }
      return boxOfPoints(points);
    }
    case 'TEXT':
    case 'MTEXT':
    case 'INSERT':
      return boxOfPoints([{ x: entity.x, y: entity.y }]);
    default:
      return null;
  }
}

/** Length in drawing units. */
export function entityLength(entity) {
  switch (entity.type) {
    case 'LINE':
      return distance(entity.x1, entity.y1, entity.x2, entity.y2);
    case 'LWPOLYLINE': {
      const v = entity.vertices;
      if (v.length < 2) return 0;
      let total = 0;
      for (let i = 1; i < v.length; i += 1) total += distance(v[i - 1].x, v[i - 1].y, v[i].x, v[i].y);
      if (entity.closed) total += distance(v.at(-1).x, v.at(-1).y, v[0].x, v[0].y);
      return total;
    }
    case 'CIRCLE':
      return 2 * Math.PI * Math.abs(entity.radius);
    case 'ARC':
      return ((Math.abs(entity.radius) * Math.PI) / 180) * arcSweep(entity.startAngle, entity.endAngle);
    default:
      return 0;
  }
}

function endpointGap(entity) {
  const first = entity.vertices[0];
  const last = entity.vertices.at(-1);
  return distance(first.x, first.y, last.x, last.y);
}

// Shoelace relative to the first vertex, so large survey coordinates keep precision.
function areaAndCentroid(vertices) {
  const origin = vertices[0];
  let twice = 0;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < vertices.length; i += 1) {
    const a = vertices[i];
    const b = vertices[(i + 1) % vertices.length];
    const ax = a.x - origin.x;
    const ay = a.y - origin.y;
    const bx = b.x - origin.x;
    const by = b.y - origin.y;
    const cross = ax * by - bx * ay;
    twice += cross;
    sx += (ax + bx) * cross;
    sy += (ay + by) * cross;
  }
  const centroid = Math.abs(twice) > ANGLE_EPS
    ? { x: origin.x + sx / (3 * twice), y: origin.y + sy / (3 * twice) }
    : {
        x: vertices.reduce((s, v) => s + v.x, 0) / vertices.length,
        y: vertices.reduce((s, v) => s + v.y, 0) / vertices.length,
      };
  return { area: Math.abs(twice) / 2, centroid };
}

/**
 * Unsigned area of a closed or near-closed straight-segment LWPOLYLINE, else null.
 * closeTolerance is in drawing units (default 1, i.e. 1 mm in a mm drawing).
 */
export function polylineArea(entity, closeTolerance = 1) {
  if (entity.type !== 'LWPOLYLINE' || entity.vertices.length < 3) return null;
  if (entity.vertices.some((v) => v.bulge !== 0)) return null;
  if (!entity.closed && endpointGap(entity) > closeTolerance) return null;
  return areaAndCentroid(entity.vertices).area;
}

const isStrictlyClosed = (entity) =>
  entity.type === 'LWPOLYLINE' && entity.vertices.length >= 3
  && (entity.closed || endpointGap(entity) <= EPS);

const unionBox = (entities) =>
  boxOfPoints(entities.flatMap((e) => {
    const box = entityBbox(e);
    return box ? corners(box) : [];
  }));

/**
 * Quantities in drawing units. Areas cover strictly closed outlines only
 * (flag set or coincident endpoints); overlapping outlines are not deducted.
 */
export function computeGeometry(doc) {
  const units = unitsFor(doc.header.insunits);
  const areaUnitLabel = `${units.symbol}²`;
  const layerMap = new Map();
  const layerRow = (name) => {
    if (!layerMap.has(name)) {
      layerMap.set(name, {
        name, declared: false, color: null, entityCount: 0, totalLength: 0,
        closedArea: 0, areaUnitLabel, types: {},
      });
    }
    return layerMap.get(name);
  };
  for (const layer of doc.layers) {
    Object.assign(layerRow(layer.name), { declared: true, color: layer.color });
  }
  const entityCountsByType = {};
  const closedRegions = [];
  let totalLength = 0;
  let totalClosedArea = 0;
  for (const entity of doc.entities) {
    const row = layerRow(entity.layer);
    const length = entityLength(entity);
    row.entityCount += 1;
    row.totalLength += length;
    row.types[entity.type] = (row.types[entity.type] ?? 0) + 1;
    entityCountsByType[entity.type] = (entityCountsByType[entity.type] ?? 0) + 1;
    totalLength += length;
    if (!isStrictlyClosed(entity) || entity.vertices.some((v) => v.bulge !== 0)) continue;
    const { area, centroid } = areaAndCentroid(entity.vertices);
    if (area <= EPS) continue;
    row.closedArea += area;
    totalClosedArea += area;
    closedRegions.push({
      entityId: entity.id, layer: entity.layer, area,
      perimeter: entityLength({ ...entity, closed: true }),
      centroid, bbox: entityBbox(entity),
    });
  }
  const layers = [...layerMap.values()];
  return {
    bbox: unionBox(doc.entities),
    units,
    totalEntities: doc.entities.length,
    entityCountsByType,
    layers,
    closedRegions,
    totals: {
      totalLength,
      totalClosedArea,
      layerCount: layers.length,
      declaredLayerCount: layers.filter((l) => l.declared).length,
      orphanLayerCount: layers.filter((l) => !l.declared && l.name !== '0').length,
    },
  };
}

// ---------------------------------------------------------------- privacy

const EMAIL_SOURCE = '[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\\.)+[A-Za-z]{2,}';
const EMAIL_RE = new RegExp(EMAIL_SOURCE);
const PLACEHOLDER_RE = /^(REDACTED|\[REDACTED\]|REDACTED_(LAYER|BLOCK)_\d+)$/;

const cleanTerms = (terms) => (terms ?? []).map((t) => String(t).trim().toLowerCase()).filter(Boolean);

/** Reasons a string is private; empty when clean. Scrub placeholders are exempt. */
function privacyReasons(value, terms) {
  if (!value || PLACEHOLDER_RE.test(value)) return [];
  const lower = value.toLowerCase();
  const slashed = lower.replaceAll('\\', '/');
  const reasons = [];
  if (slashed.includes('/users/') || slashed.includes('/home/')) reasons.push('user directory path');
  if (EMAIL_RE.test(value)) reasons.push('email address');
  if (terms.some((t) => lower.includes(t) || slashed.includes(t))) reasons.push('forbidden term');
  return reasons;
}

/** Masks paths, emails and forbidden terms so reports do not repeat the leak. */
function mask(value, terms = []) {
  let out = String(value)
    .replace(new RegExp(EMAIL_SOURCE, 'g'), '[email]')
    .replace(/(?:[A-Za-z]:)?[^\s"'|]*[\\/](?:users|home)[\\/].*/gi, '[user path]');
  for (const term of terms) {
    out = out.replace(new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '[term]');
  }
  return out;
}

const isStringCode = (code) =>
  (code >= 1 && code <= 8) || (code >= 300 && code <= 309) || (code >= 1000 && code <= 1009);

const UNSCANNED_HEADER = new Set(['$INSUNITS', '$ACADVER']);

const privateHeaderPairs = (variable, terms) =>
  UNSCANNED_HEADER.has(variable.name)
    ? []
    : variable.pairs.filter((p) => isStringCode(p.code) && privacyReasons(p.value, terms).length);

// ---------------------------------------------------------------- audit

function degeneracy(entity) {
  switch (entity.type) {
    case 'LINE':
      return entityLength(entity) <= EPS
        ? ['DEGENERATE_LINE', 'Zero-length line', 'Start and end points coincide.'] : null;
    case 'CIRCLE':
      return entity.radius <= EPS
        ? ['DEGENERATE_CIRCLE', 'Zero-radius circle', `Radius is ${entity.radius}.`] : null;
    case 'ARC':
      if (entity.radius <= EPS) {
        return ['DEGENERATE_ARC', 'Zero-radius arc', `Radius is ${entity.radius}.`];
      }
      return arcSweep(entity.startAngle, entity.endAngle) <= ANGLE_EPS
        ? ['DEGENERATE_ARC', 'Zero-sweep arc', `Start and end angle are both ${entity.startAngle}°.`] : null;
    case 'LWPOLYLINE':
      if (entity.vertices.length < 2) {
        return ['DEGENERATE_POLYLINE', 'Polyline with fewer than 2 vertices', `Vertex count is ${entity.vertices.length}.`];
      }
      // A bulge between two distinct points still has chord length, so chords suffice.
      return entityLength(entity) <= EPS
        ? ['DEGENERATE_POLYLINE', 'Zero-length polyline', 'All vertices coincide.'] : null;
    default:
      return null;
  }
}

function nearClosedGap(entity, units, limitMm) {
  if (entity.type !== 'LWPOLYLINE' || entity.closed || entity.vertices.length < 3) return null;
  if (degeneracy(entity)) return null;
  const gap = endpointGap(entity);
  const gapMm = gap * (units.mmFactor ?? 1);
  return gap > EPS && gapMm <= limitMm + ANGLE_EPS ? { gap, gapMm } : null;
}

function locationOf(box) {
  if (!box) return null;
  return { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2, bbox: box };
}

const round = (value, digits = 3) => Number(value.toFixed(digits));

const PRIVACY_ENTITY = {
  TEXT: ['PRIVACY_TEXT', 'content', 'TEXT'],
  MTEXT: ['PRIVACY_MTEXT', 'content', 'MTEXT'],
  INSERT: ['PRIVACY_BLOCK', 'blockName', 'INSERT block name'],
};

/**
 * Pre-delivery checks. Finding details never quote private values; the
 * `layer` field keeps the real name so the UI can locate it.
 */
export function auditDocument(doc, options = {}) {
  const terms = cleanTerms(options.forbiddenTerms);
  const nearLimit = options.nearClosedGapMm ?? 1.0;
  const units = unitsFor(doc.header.insunits);
  const findings = [];
  const add = (code, category, severity, title, detail, fixHint, where = {}) => {
    const { entity = null, layer = null, lineNumber = null, location = null } = where;
    findings.push({
      id: `F-${String(findings.length + 1).padStart(2, '0')}`,
      code, category, severity,
      entityId: entity?.id ?? null,
      layer: entity?.layer ?? layer,
      lineNumber: entity?.lineNumber ?? lineNumber,
      location: entity ? locationOf(entityBbox(entity)) : location,
      title, detail, fixHint,
    });
  };

  for (const variable of doc.header.variables) {
    const hits = privateHeaderPairs(variable, terms);
    if (!hits.length) continue;
    const reasons = [...new Set(hits.flatMap((p) => privacyReasons(p.value, terms)))];
    add('PRIVACY_HEADER', 'privacy', 'error', 'Private data in drawing header',
      `Header variable ${mask(variable.name, terms)} contains: ${reasons.join(', ')}.`,
      'Export a scrubbed copy; the value is replaced with REDACTED.',
      { lineNumber: hits[0].line });
  }

  const declared = new Set(doc.layers.map((l) => l.name));
  const layerNames = new Map(doc.layers.map((l) => [l.name, l.lineNumber ?? null]));
  for (const e of doc.entities) if (!layerNames.has(e.layer)) layerNames.set(e.layer, e.lineNumber);
  for (const [name, lineNumber] of layerNames) {
    const reasons = privacyReasons(name, terms);
    if (!reasons.length) continue;
    add('PRIVACY_LAYER', 'privacy', 'error', 'Private data in layer name',
      `A layer name contains: ${reasons.join(', ')}.`,
      'Rename the layer; the scrubbed copy uses a REDACTED_LAYER name.',
      { layer: name, lineNumber });
  }

  for (const entity of doc.entities) {
    if (entity.layer !== '0' && !declared.has(entity.layer)) {
      add('ORPHAN_LAYER', 'layers', 'error', 'Entity on undeclared layer',
        `${entity.rawType ?? entity.type} uses layer "${mask(entity.layer, terms)}", which is not in the LAYER table.`,
        'Declare the layer, or move or delete the entity if it is leftover content.', { entity });
    }
    const degenerate = degeneracy(entity);
    if (degenerate) {
      const [code, title, detail] = degenerate;
      add(code, 'geometry', 'error', title, detail, 'Delete the degenerate entity.', { entity });
    }
    if (Object.hasOwn(PRIVACY_ENTITY, entity.type)) {
      const [code, field, label] = PRIVACY_ENTITY[entity.type];
      const reasons = privacyReasons(entity[field], terms);
      if (reasons.length) {
        add(code, 'privacy', 'error', `Private data in ${label}`,
          `${label} contains: ${reasons.join(', ')}.`,
          'Remove or redact the value before delivery.', { entity });
      }
    }
    const near = nearClosedGap(entity, units, nearLimit);
    if (near) {
      const first = entity.vertices[0];
      const last = entity.vertices.at(-1);
      const measured = units.mmFactor === null
        ? `${round(near.gap)} drawing units (read as mm)`
        : `${round(near.gapMm)} mm`;
      add('NEAR_CLOSED_POLYLINE', 'closure', 'warning', 'Outline almost closed',
        `Endpoint gap is ${measured}; the closed flag is not set.`,
        'Set the closed flag after confirming the outline is meant to be closed.',
        { entity });
      Object.assign(findings.at(-1), {
        gap: near.gap,
        gapMm: near.gapMm,
        location: locationOf(boxOfPoints([first, last])),
      });
    }
    if (entity.type === 'UNKNOWN') {
      add('UNSUPPORTED_ENTITY', 'coverage', 'warning', 'Entity type not checked',
        `${entity.rawType} is not modeled: it is not measured or checked for geometry or text.`,
        'Review this entity in your CAD application. It is left out of the scrubbed copy.', { entity });
    }
  }

  if (units.code === 0 || units.mmFactor === null) {
    add('MISSING_UNITS', 'units', 'warning', 'Drawing units not declared',
      units.code === 0 ? '$INSUNITS is missing or Unitless.' : `$INSUNITS code ${units.code} is not recognised.`,
      'Set INSUNITS in the source drawing (4 = millimeters, 6 = meters).');
  } else {
    add('UNITS_DECLARED', 'units', 'info', 'Drawing units declared',
      `$INSUNITS = ${units.code} (${units.name}).`, 'No action needed.');
  }

  const count = (severity) => findings.filter((f) => f.severity === severity).length;
  const errorCount = count('error');
  const warningCount = count('warning');
  const summaryByCategory = {};
  for (const f of findings) {
    summaryByCategory[f.category] ??= { error: 0, warning: 0, info: 0, total: 0 };
    summaryByCategory[f.category][f.severity] += 1;
    summaryByCategory[f.category].total += 1;
  }
  return {
    verdict: errorCount > 0 ? 'BLOCK' : warningCount > 0 ? 'WARN' : 'PASS',
    errorCount,
    warningCount,
    infoCount: count('info'),
    findings,
    summaryByCategory,
  };
}

// ---------------------------------------------------------------- scrub + write

function serialize(doc) {
  const out = [];
  const pair = (code, value) => out.push(String(code), String(value).replace(/[\r\n]+/g, ' '));
  const section = (name) => {
    pair(0, 'SECTION');
    pair(2, name);
  };

  section('HEADER');
  const names = new Set(doc.header.variables.map((v) => v.name));
  if (!names.has('$ACADVER')) {
    pair(9, '$ACADVER');
    pair(1, 'AC1015');
  }
  for (const variable of doc.header.variables) {
    pair(9, variable.name);
    for (const p of variable.pairs) pair(p.code, p.value);
  }
  pair(0, 'ENDSEC');

  section('TABLES');
  pair(0, 'TABLE');
  pair(2, 'LAYER');
  pair(70, doc.layers.length);
  for (const layer of doc.layers) {
    pair(0, 'LAYER');
    pair(2, layer.name);
    pair(70, layer.flags);
    pair(62, layer.color);
    pair(6, layer.lineType);
  }
  pair(0, 'ENDTAB');
  pair(0, 'ENDSEC');

  section('ENTITIES');
  const subclasses = {
    LINE: 'AcDbLine', LWPOLYLINE: 'AcDbPolyline', CIRCLE: 'AcDbCircle', ARC: 'AcDbCircle',
    TEXT: 'AcDbText', MTEXT: 'AcDbMText', INSERT: 'AcDbBlockReference',
  };
  for (const e of doc.entities) {
    pair(0, e.type === 'UNKNOWN' ? e.rawType : e.type);
    if (e.type === 'UNKNOWN') {
      pair(8, e.layer);
      continue;
    }
    // Group code 100 markers are mandatory from AC1015 on.
    pair(100, 'AcDbEntity');
    pair(8, e.layer);
    if (e.color !== undefined) pair(62, e.color);
    pair(100, subclasses[e.type]);
    const point = (x, y) => {
      pair(10, x);
      pair(20, y);
    };
    if (e.type === 'LINE') {
      point(e.x1, e.y1);
      pair(11, e.x2);
      pair(21, e.y2);
    } else if (e.type === 'LWPOLYLINE') {
      pair(90, e.vertices.length);
      pair(70, e.closed ? 1 : 0);
      for (const v of e.vertices) {
        point(v.x, v.y);
        if (v.bulge !== 0) pair(42, v.bulge);
      }
    } else if (e.type === 'CIRCLE' || e.type === 'ARC') {
      point(e.cx, e.cy);
      pair(40, e.radius);
      if (e.type === 'ARC') {
        pair(100, 'AcDbArc');
        pair(50, e.startAngle);
        pair(51, e.endAngle);
      }
    } else if (e.type === 'INSERT') {
      pair(2, e.blockName);
      point(e.x, e.y);
      pair(41, e.scaleX);
      pair(42, e.scaleY);
      pair(50, e.rotation);
    } else {
      point(e.x, e.y);
      pair(40, e.height);
      let rest = e.content;
      // MTEXT values over 250 characters continue in group code 3 chunks.
      while (e.type === 'MTEXT' && rest.length > 250) {
        pair(3, rest.slice(0, 250));
        rest = rest.slice(250);
      }
      pair(1, rest);
      if (e.rotation) pair(50, e.rotation);
    }
  }
  pair(0, 'ENDSEC');
  pair(0, 'EOF');
  return `${out.join('\n')}\n`;
}

/**
 * Returns a cleaned, minimal ASCII DXF; `doc` is not modified. Only HEADER,
 * the LAYER table and modeled entities are written, so BLOCKS, OBJECTS and
 * unmodeled entities do not carry over. Ids refer to the input document.
 */
export function scrubAndWriteDxf(doc, options = {}) {
  const {
    scrubPrivate = true,
    removeDegenerate = true,
    declareOrphanLayers = true,
    closeNearClosed = true,
    nearClosedGapMm = 1.0,
  } = options;
  const terms = cleanTerms(options.forbiddenTerms);
  const copy = structuredClone(doc);
  const units = unitsFor(copy.header.insunits);
  const actionsApplied = [];
  const removed = [];
  const modified = new Set();
  const isPrivate = (value) => scrubPrivate && privacyReasons(value, terms).length > 0;

  for (const variable of scrubPrivate ? copy.header.variables : []) {
    const targets = variable.name === '$LASTSAVEDBY'
      ? variable.pairs.filter((p) => p.value && p.value !== 'REDACTED')
      : privateHeaderPairs(variable, terms);
    if (!targets.length) continue;
    for (const p of targets) p.value = 'REDACTED';
    actionsApplied.push(`Redacted header variable ${mask(variable.name, terms)}.`);
  }
  if (scrubPrivate && copy.header.lastSavedBy) copy.header.lastSavedBy = 'REDACTED';

  const usedNames = new Set([...copy.layers.map((l) => l.name), ...copy.entities.map((e) => e.layer)]);
  const renamer = (prefix, taken) => {
    const map = new Map();
    let next = 0;
    return (name) => {
      if (!map.has(name)) {
        let candidate;
        do candidate = `${prefix}_${(next += 1)}`; while (taken.has(candidate));
        map.set(name, candidate);
      }
      return map.get(name);
    };
  };
  const renameLayer = renamer('REDACTED_LAYER', usedNames);
  const renameBlock = renamer('REDACTED_BLOCK', new Set(copy.entities.map((e) => e.blockName)));
  const renamedLayers = new Set();
  for (const layer of copy.layers) {
    if (isPrivate(layer.name)) {
      renamedLayers.add(layer.name);
      layer.name = renameLayer(layer.name);
    }
    if (isPrivate(layer.lineType)) layer.lineType = 'CONTINUOUS';
  }

  const kept = [];
  for (const entity of copy.entities) {
    if (removeDegenerate && degeneracy(entity)) {
      removed.push(entity.id);
      actionsApplied.push(`Removed degenerate ${entity.type} ${entity.id}.`);
      continue;
    }
    if (entity.type === 'UNKNOWN') {
      // A type-and-layer stub is not a valid entity and can stop CAD from opening the file.
      removed.push(entity.id);
      actionsApplied.push(`Left out unmodeled ${entity.rawType} ${entity.id}; restore it from the original if needed.`);
      continue;
    }
    if (isPrivate(entity.layer)) {
      renamedLayers.add(entity.layer);
      entity.layer = renameLayer(entity.layer);
      modified.add(entity.id);
    }
    if ((entity.type === 'TEXT' || entity.type === 'MTEXT') && isPrivate(entity.content)) {
      entity.content = '[REDACTED]';
      modified.add(entity.id);
      actionsApplied.push(`Redacted ${entity.type} ${entity.id}.`);
    }
    if (entity.type === 'INSERT' && isPrivate(entity.blockName)) {
      entity.blockName = renameBlock(entity.blockName);
      modified.add(entity.id);
      actionsApplied.push(`Renamed private block reference ${entity.id}.`);
    }
    if (closeNearClosed && nearClosedGap(entity, units, nearClosedGapMm)) {
      entity.closed = true;
      modified.add(entity.id);
      actionsApplied.push(`Closed near-closed polyline ${entity.id}.`);
    }
    kept.push(entity);
  }
  copy.entities = kept;
  if (renamedLayers.size) actionsApplied.push(`Renamed ${renamedLayers.size} private layer name(s).`);

  if (declareOrphanLayers) {
    const declared = new Set(copy.layers.map((l) => l.name));
    for (const { layer } of kept) {
      if (layer === '0' || declared.has(layer)) continue;
      declared.add(layer);
      copy.layers.push({ name: layer, color: 7, lineType: 'CONTINUOUS', flags: 0 });
      actionsApplied.push(`Declared layer ${layer} in the LAYER table.`);
    }
  }
  if (kept.some((e) => e.type === 'INSERT')) {
    actionsApplied.push('Note: block definitions are not written; INSERT references need their blocks from the original.');
  }

  return {
    dxfText: serialize(copy),
    actionsApplied,
    removedEntityIds: removed,
    modifiedEntityIds: [...modified],
  };
}

// ---------------------------------------------------------------- convenience + report

export function analyzeDxf(text, options = {}) {
  const parsed = parseDxf(text);
  if (!parsed.ok) return parsed;
  const { doc } = parsed;
  return { ok: true, doc, geometry: computeGeometry(doc), audit: auditDocument(doc, options) };
}

const number = (value) => String(round(value));

/**
 * Plain Markdown preflight sheet. extraMeta.forbiddenTerms masks those terms;
 * its other entries are listed in the header table.
 */
export function formatAuditMarkdown(name, geometry, audit, extraMeta = {}) {
  const { forbiddenTerms, ...meta } = extraMeta;
  const terms = cleanTerms(forbiddenTerms);
  const cell = (value) => mask(value, terms).replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
  const table = (headers, rows, align = []) => [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map((_, i) => (align.includes(i) ? '---:' : '---')).join(' | ')} |`,
    ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`),
  ];
  const { units, bbox, totals } = geometry;
  const lines = [
    `# DXF preflight: ${cell(name)}`,
    '',
    ...table(['Item', 'Value'], [
      ['Verdict', audit.verdict],
      ['Errors / warnings / info', `${audit.errorCount} / ${audit.warningCount} / ${audit.infoCount}`],
      ['Units', `${units.name} ($INSUNITS ${units.code})`],
      ['Extents (W × H)', bbox ? `${number(bbox.width)} × ${number(bbox.height)} ${units.symbol}` : 'n/a'],
      ['Extents min → max', bbox ? `(${number(bbox.minX)}, ${number(bbox.minY)}) → (${number(bbox.maxX)}, ${number(bbox.maxY)})` : 'n/a'],
      ['Entities', geometry.totalEntities],
      ['Layers (declared / orphan)', `${totals.layerCount} (${totals.declaredLayerCount} / ${totals.orphanLayerCount})`],
      ['Total length', `${number(totals.totalLength)} ${units.symbol}`],
      ['Sum of closed outlines', `${number(totals.totalClosedArea)} ${units.symbol}²`],
      ...Object.entries(meta),
    ]),
    '',
    '## Findings',
    '',
  ];
  if (!audit.findings.length) {
    lines.push('No findings.');
  } else {
    lines.push(...table(
      ['ID', 'Severity', 'Code', 'Entity', 'Layer', 'DXF line', 'Position (x, y)', 'Detail', 'Fix'],
      audit.findings.map((f) => [
        f.id, f.severity, f.code, f.entityId ?? '-', f.layer ?? '-', f.lineNumber ?? '-',
        f.location ? `${number(f.location.x)}, ${number(f.location.y)}` : '-',
        f.detail, f.fixHint,
      ]),
      [5],
    ));
  }
  lines.push('', '## Layers', '', ...table(
    ['Layer', 'Declared', 'Entities', `Length (${units.symbol})`, `Closed area (${units.symbol}²)`],
    geometry.layers.map((l) => [
      l.name, l.declared ? 'yes' : 'no', l.entityCount, number(l.totalLength), number(l.closedArea),
    ]),
    [2, 3, 4],
  ));
  if (geometry.closedRegions.length) {
    lines.push('', '## Closed outlines', '', ...table(
      ['Entity', 'Layer', `Area (${units.symbol}²)`, `Perimeter (${units.symbol})`, 'Centroid (x, y)'],
      geometry.closedRegions.map((r) => [
        r.entityId, r.layer, number(r.area), number(r.perimeter),
        `${number(r.centroid.x)}, ${number(r.centroid.y)}`,
      ]),
      [2, 3],
    ));
  }
  lines.push(
    '',
    'Scope: HEADER, LAYER table and ENTITIES of an ASCII DXF. Block definitions and layouts are not checked. '
      + 'Bulged segments are measured as chords and excluded from areas. Overlapping outlines are not deducted from the area sum.',
    '',
  );
  return lines.join('\n');
}
