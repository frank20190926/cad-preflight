// Built-in sample drawings. Coordinates are millimetres. The records below are
// expanded into plain ASCII DXF text.

const flat = (pairs) => pairs.map(([code, value]) => `${code}\n${value}`).join('\n');

const line = (layer, x1, y1, x2, y2) =>
  [[0, 'LINE'], [8, layer], [10, x1], [20, y1], [11, x2], [21, y2]];

const poly = (layer, points, closed = true) => [
  [0, 'LWPOLYLINE'], [8, layer], [90, points.length], [70, closed ? 1 : 0],
  ...points.flatMap(([x, y]) => [[10, x], [20, y]]),
];

const rect = (layer, x1, y1, x2, y2) => poly(layer, [[x1, y1], [x2, y1], [x2, y2], [x1, y2]]);

const circle = (layer, x, y, r) => [[0, 'CIRCLE'], [8, layer], [10, x], [20, y], [40, r]];

const arc = (layer, x, y, r, start, end) =>
  [[0, 'ARC'], [8, layer], [10, x], [20, y], [40, r], [50, start], [51, end]];

const text = (layer, x, y, height, content, rotation = 0) => [
  [0, 'TEXT'], [8, layer], [10, x], [20, y], [40, height], [1, content],
  ...(rotation ? [[50, rotation]] : []),
];

const SUBCLASS = {
  LINE: 'AcDbLine', LWPOLYLINE: 'AcDbPolyline', CIRCLE: 'AcDbCircle', ARC: 'AcDbCircle', TEXT: 'AcDbText',
};

// AC1015 readers require the group code 100 subclass markers.
function withSubclasses([type, layer, ...data]) {
  const record = [type, [100, 'AcDbEntity'], layer, [100, SUBCLASS[type[1]]], ...data];
  if (type[1] === 'ARC') record.splice(record.findIndex(([code]) => code === 50), 0, [100, 'AcDbArc']);
  return record;
}

function buildDxf({ header, layers, entities }) {
  return `${flat([
    [0, 'SECTION'], [2, 'HEADER'],
    ...header.flatMap(([name, code, value]) => [[9, name], [code, value]]),
    [0, 'ENDSEC'],
    [0, 'SECTION'], [2, 'TABLES'],
    [0, 'TABLE'], [2, 'LAYER'], [70, layers.length],
    ...layers.flatMap(([name, color, lineType = 'CONTINUOUS']) =>
      [[0, 'LAYER'], [2, name], [70, 0], [62, color], [6, lineType]]),
    [0, 'ENDTAB'], [0, 'ENDSEC'],
    [0, 'SECTION'], [2, 'ENTITIES'],
    ...entities.flatMap(withSubclasses),
    [0, 'ENDSEC'], [0, 'EOF'],
  ])}\n`;
}

// Kitchen: 3600 x 4200 clear, 110 walls, door in the south wall, window in the north wall.
const kitchen = buildDxf({
  header: [
    ['$ACADVER', 1, 'AC1015'],
    ['$INSUNITS', 70, 4],
    ['$LASTSAVEDBY', 1, 'frank'],
    ['$PROJECTNAME', 1, '/Users/frank/Clients/HoopPine_Kitchen.dxf'],
  ],
  layers: [
    ['A-WALL', 7], ['A-GLAZ', 4], ['A-DOOR', 3], ['A-CASE', 2], ['A-CASE-ISLD', 2],
    ['A-APPL', 5], ['A-FIXT', 6], ['A-ANNO', 7], ['A-DIMS', 8],
  ],
  entities: [
    poly('A-WALL', [[3320, -110], [3710, -110], [3710, 4310], [2400, 4310], [2400, 4200], [3600, 4200], [3600, 0], [3320, 0]]),
    poly('A-WALL', [[900, 4310], [-110, 4310], [-110, -110], [2500, -110], [2500, 0], [0, 0], [0, 4200], [900, 4200]]),
    // Window
    line('A-GLAZ', 900, 4200, 2400, 4200),
    line('A-GLAZ', 900, 4255, 2400, 4255),
    line('A-GLAZ', 900, 4310, 2400, 4310),
    // 820 door, hinged on the east jamb, swinging inward
    line('A-DOOR', 3320, 0, 3320, 820),
    arc('A-DOOR', 3320, 0, 820, 90, 180),
    // L-shaped base cabinets, 600 deep
    poly('A-CASE', [[0, 900], [600, 900], [600, 3600], [3000, 3600], [3000, 4200], [0, 4200]]),
    // Island 900 x 1400: last vertex stops 0.65 short of the first
    poly('A-CASE-ISLD', [[1600, 1300], [2500, 1300], [2500, 2700], [1600, 2700], [1600, 1300.65]], false),
    // Three built-in appliance bays: fridge, cooktop, dishwasher
    rect('A-APPL', 20, 920, 580, 1640),
    rect('A-APPL', 60, 2100, 540, 2700),
    circle('A-APPL', 190, 2250, 85),
    circle('A-APPL', 410, 2250, 65),
    circle('A-APPL', 190, 2540, 65),
    circle('A-APPL', 410, 2540, 85),
    rect('A-APPL', 2220, 3620, 2820, 4180),
    // Sink under the window
    rect('A-FIXT', 1300, 3700, 2000, 4100),
    circle('A-FIXT', 1650, 3900, 45),
    // Dimensions
    line('A-DIMS', 0, -450, 3600, -450),
    line('A-DIMS', 0, -520, 0, -380),
    line('A-DIMS', 3600, -520, 3600, -380),
    text('A-DIMS', 1660, -410, 110, '3600'),
    line('A-DIMS', -450, 0, -450, 4200),
    line('A-DIMS', -520, 0, -380, 0),
    line('A-DIMS', -520, 4200, -380, 4200),
    text('A-DIMS', -490, 1960, 110, '4200', 90),
    // Annotation
    text('A-ANNO', 1720, 3100, 130, 'KITCHEN 3600 x 4200'),
    text('A-ANNO', 150, 1250, 90, 'FRIDGE'),
    text('A-ANNO', 140, 2760, 80, 'COOKTOP'),
    text('A-ANNO', 2440, 3860, 90, 'DW'),
    text('A-ANNO', 1520, 3760, 80, 'SINK'),
    text('A-ANNO', 1730, 1975, 50, 'ISLAND 900 x 1400'),
    text('A-ANNO', 0, -760, 90, 'CLIENT: owner.hooppine@example.com'),
    // Leftovers that should not ship
    line('A-CASE', 3000, 3600, 3000, 3600),
    line('TEMP_REDLINE', 600, 2000, 1600, 2000),
  ],
});

// Offshore main deck: 18000 x 12000.
const offshore = buildDxf({
  header: [['$ACADVER', 1, 'AC1015'], ['$INSUNITS', 70, 4]],
  layers: [
    ['S-DECK', 7], ['S-RAIL', 2], ['M-EQPT-FDN', 5], ['M-EQPT-PED', 4], ['M-CRANE', 1],
    ['G-ESCAPE', 3], ['G-ANNO', 7],
  ],
  entities: [
    rect('S-DECK', 0, 0, 18000, 12000),
    rect('S-RAIL', 150, 150, 17850, 11850),
    // Equipment foundation blocks
    rect('M-EQPT-FDN', 1500, 1500, 3900, 2900),
    rect('M-EQPT-FDN', 4700, 1500, 7100, 2900),
    rect('M-EQPT-FDN', 1800, 7600, 7800, 9800),
    rect('M-EQPT-FDN', 9500, 1500, 12500, 3300),
    rect('M-EQPT-FDN', 13500, 1500, 16800, 4500),
    // Pump and vessel pedestals
    circle('M-EQPT-PED', 2700, 2200, 350),
    circle('M-EQPT-PED', 5900, 2200, 350),
    circle('M-EQPT-PED', 2900, 8700, 600),
    circle('M-EQPT-PED', 6700, 8700, 600),
    // Crane pedestal and 270° slew envelope
    circle('M-CRANE', 15000, 9000, 600),
    circle('M-CRANE', 15000, 9000, 450),
    arc('M-CRANE', 15000, 9000, 2500, 135, 45),
    line('M-CRANE', 15000, 9000, 13232.233, 10767.767),
    line('M-CRANE', 15000, 9000, 16767.767, 10767.767),
    // 1200 wide lifeboat escape route with direction arrows
    rect('G-ESCAPE', 600, 5000, 17400, 6200),
    line('G-ESCAPE', 1200, 5600, 16800, 5600),
    line('G-ESCAPE', 16800, 5600, 16400, 5850),
    line('G-ESCAPE', 16800, 5600, 16400, 5350),
    line('G-ESCAPE', 9000, 5600, 8600, 5850),
    line('G-ESCAPE', 9000, 5600, 8600, 5350),
    // Tags
    text('G-ANNO', 2300, 3100, 220, 'P-101A'),
    text('G-ANNO', 5500, 3100, 220, 'P-101B'),
    text('G-ANNO', 4350, 10050, 250, 'V-201 SEPARATOR'),
    text('G-ANNO', 10100, 3500, 220, 'E-301 EXCHANGER'),
    text('G-ANNO', 14300, 4700, 220, 'MCC-401'),
    text('G-ANNO', 14500, 7900, 220, 'CR-501 CRANE'),
    text('G-ANNO', 10400, 5920, 180, 'ESCAPE ROUTE TO LIFEBOAT 1200 CLR'),
    text('G-ANNO', 600, 11300, 300, 'MAIN DECK 18000 x 12000'),
  ],
});

// Bathroom: 2800 x 2200 clear, 100 walls. $INSUNITS is deliberately absent.
const bathroom = buildDxf({
  header: [['$ACADVER', 1, 'AC1015']],
  layers: [
    ['A-WALL', 7], ['A-GLAZ', 4], ['A-DOOR', 3], ['A-CASE', 2], ['A-FIXT', 6],
    ['A-SHFT', 8], ['A-ANNO', 7],
  ],
  entities: [
    poly('A-WALL', [[2570, -100], [2900, -100], [2900, 2300], [-100, 2300], [-100, -100], [1750, -100],
      [1750, 0], [0, 0], [0, 2200], [2800, 2200], [2800, 0], [2570, 0]]),
    // Shower tray and glass partition
    rect('A-FIXT', 0, 1300, 900, 2200),
    line('A-GLAZ', 930, 2200, 930, 1270),
    line('A-GLAZ', 930, 1270, 250, 1270),
    // Vanity and basin
    rect('A-CASE', 1100, 1750, 2000, 2200),
    circle('A-FIXT', 1550, 1975, 180),
    // WC
    rect('A-FIXT', 2600, 900, 2800, 1380),
    circle('A-FIXT', 2390, 1140, 200),
    // Pipe duct
    rect('A-SHFT', 2450, 1850, 2800, 2200),
    // 820 door
    line('A-DOOR', 2570, 0, 2570, 820),
    arc('A-DOOR', 2570, 0, 820, 90, 180),
    text('A-ANNO', 230, 1750, 90, 'SHOWER'),
    text('A-ANNO', 1380, 1620, 90, 'VANITY 900'),
    text('A-ANNO', 2300, 1420, 90, 'WC'),
    text('A-ANNO', 2500, 1760, 70, 'DUCT'),
    text('A-ANNO', 700, 600, 110, 'BATH 2800 x 2200'),
    // Defects
    line('XREF_OLD', 0, 1150, 1050, 1150),
    arc('A-FIXT', 450, 1750, 0, 0, 90),
  ],
});

export const SAMPLE_DRAWINGS = Object.freeze([
  Object.freeze({
    id: 'sydney-kitchen-remodel',
    title: 'Kitchen Remodel Floor Plan — Pre-Delivery Draft',
    subtitle: '3600 × 4200 mm residential kitchen',
    discipline: 'Interior / residential',
    expectedVerdict: 'BLOCK',
    description: 'Seeded with five delivery defects: a user path in the header, a client email in a note, '
      + 'a zero-length line, an island outline open by 0.65 mm and a line on an undeclared layer.',
    dxfText: kitchen,
  }),
  Object.freeze({
    id: 'offshore-deck-layout',
    title: 'Offshore Platform Main Deck — Equipment Arrangement',
    subtitle: '18000 × 12000 mm main deck',
    discipline: 'Offshore / mechanical layout',
    expectedVerdict: 'PASS',
    description: 'Clean drawing with declared layers and closed outlines, for checking area and length take-off.',
    dxfText: offshore,
  }),
  Object.freeze({
    id: 'compact-bath-renovation',
    title: 'Compact Bathroom Renovation — Redline Check',
    subtitle: '2800 × 2200 compact bathroom',
    discipline: 'Interior / renovation',
    expectedVerdict: 'BLOCK',
    description: 'A leftover wall line on an undeclared layer, a zero-radius arc and no declared drawing units.',
    dxfText: bathroom,
  }),
]);
