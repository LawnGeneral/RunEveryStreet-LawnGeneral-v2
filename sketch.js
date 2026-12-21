let navMode = false; // TRUE = Solver Active, FALSE = Prep Mode
const HEADER_H = 40; // height of your top bar/logo area
let mapPanZoomMode = true; // true = pan/zoom map, false = edit/trim on canvas
let currentroute = null;
let totalRoadsDist = 0; 
let totaledgedoublings = 0;
var deletedEdgesStack = [];
var remainingedges;
var bestdistance = Infinity;
let distToStartCache = null; // Map<Node, distance> from every node back to start

async function loadLifeMapGrid() {
  try {
    const response = await fetch("strava_lifemap_grid_10m.csv.gz");

    const decompressedStream = response.body.pipeThrough(
      new DecompressionStream("gzip")
    );

    const text = await new Response(decompressedStream).text();
    const lines = text.trim().split("\n");

    lifeMapVisitedCells.clear();

    // Skip the first line: lat_i,lon_i
    for (let i = 1; i < lines.length; i++) {
      const parts = lines[i].trim().split(",");
      if (parts.length !== 2) continue;

      lifeMapVisitedCells.add(parts[0] + "," + parts[1]);
    }

    lifeMapLoaded = true;
    // An unusually fast road response can beat the history download.
    for (const e of edges) {
      if (e.isOptionalConnector) continue;
      e.traveled = isLifeMapEdgeVisited(e);
      e.newRoadValue = e.traveled ? 0 : e.distance;
    }
    if (edges.length) redraw();

    console.log(
      "LifeMap loaded:",
      lifeMapVisitedCells.size,
      "visited cells"
    );
  } catch (err) {
    console.error("LifeMap failed to load:", err);
    lifeMapLoaded = false;
  }
}

function getLifeMapCellKey(lat, lon) {
  const CELL_M = 10;
  const LAT_STEP = CELL_M / 111320;

  const lat_i = Math.round(lat / LAT_STEP);
  const representativeLat = lat_i * LAT_STEP;

  const lonStep =
    CELL_M /
    (111320 *
      Math.max(
        0.2,
        Math.cos(representativeLat * Math.PI / 180)
      ));

  const lon_i = Math.round(lon / lonStep);

  return lat_i + "," + lon_i;
}

function isLifeMapLocationVisited(lat, lon) {
  if (!lifeMapLoaded) return false;

  const CELL_M = 10;

  const latOffset = CELL_M / 111320;

  const lonOffset =
    CELL_M /
    (111320 * Math.max(
      0.2,
      Math.cos(lat * Math.PI / 180)
    ));

  // Check the location plus the 8 neighboring ~10 m cells.
  // This allows for normal GPS/OSM positioning differences.
  for (let y = -1; y <= 1; y++) {
    for (let x = -1; x <= 1; x++) {

      const testLat = lat + y * latOffset;
      const testLon = lon + x * lonOffset;

      const key = getLifeMapCellKey(testLat, testLon);

      if (lifeMapVisitedCells.has(key)) {
        return true;
      }
    }
  }

  return false;
}

function isLifeMapEdgeVisited(edge) {
  if (!lifeMapLoaded || !edge || !edge.from || !edge.to) {
    return false;
  }

  const distanceM = Math.max(1, edge.distance || 1);

  // Test points roughly every 10 meters along the road segment.
  const sampleCount = Math.max(
    3,
    Math.ceil(distanceM / 10) + 1
  );

  let visitedSamples = 0;

  for (let i = 0; i < sampleCount; i++) {
    const t = i / (sampleCount - 1);

    const lat =
      edge.from.lat +
      (edge.to.lat - edge.from.lat) * t;

    const lon =
      edge.from.lon +
      (edge.to.lon - edge.from.lon) * t;

    if (isLifeMapLocationVisited(lat, lon)) {
      visitedSamples++;
    }
  }

  const visitedFraction =
    visitedSamples / sampleCount;

  // Require most of the road to match your GPS history.
  // This helps avoid counting a street just because you crossed it.
  return visitedFraction >= 0.6;
}


function getEdgeMidpoint(edge) {
  return {
    lat: (edge.from.lat + edge.to.lat) / 2,
    lon: (edge.from.lon + edge.to.lon) / 2
  };
}

function getLatLonDistanceM(lat1, lon1, lat2, lon2) {
  const R = 6371000;

  const p1 = lat1 * Math.PI / 180;
  const p2 = lat2 * Math.PI / 180;

  const dLat =
    (lat2 - lat1) * Math.PI / 180;

  const dLon =
    (lon2 - lon1) * Math.PI / 180;

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(p1) *
      Math.cos(p2) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);

  const c =
    2 * Math.atan2(
      Math.sqrt(a),
      Math.sqrt(1 - a)
    );

  return R * c;
}


// --- Route style selector ---
// These profiles do NOT change the required road coverage.
// They only change how the Euler route is ordered after the graph is made traversable.
const ROUTE_PROFILES = [
  {
    key: "shortest",
    label: "Shortest",
    description: "lowest-distance baseline; fewest ordering preferences",
    maxOverShortestPct: 0,
    turnWeight: 0.25,
    uTurnPenalty: 80,
    pocketBonus: 0,
    pocketScale: 0,
    pocketMaxReduction: 0,
    pocketFraction: 0.02,
    minPocket: 3,
    sameWayBonus: 5,
    repeatedTraversalBonus: 2
  },
  {
    key: "balanced",
    label: "Balanced",
    description: "near-shortest, clears small pockets and avoids awkward turns",
    maxOverShortestPct: 5,
    turnWeight: 1.0,
    uTurnPenalty: 200,
    pocketBonus: 220,
    pocketScale: 20,
    pocketMaxReduction: 200,
    pocketFraction: 0.06,
    minPocket: 6,
    sameWayBonus: 15,
    repeatedTraversalBonus: 5
  },
  {
    key: "watch",
    label: "Watch-friendly",
    description: "more aggressive about clearing spurs and avoiding U-turn-like choices",
    maxOverShortestPct: 8,
    turnWeight: 1.35,
    uTurnPenalty: 450,
    pocketBonus: 420,
    pocketScale: 35,
    pocketMaxReduction: 360,
    pocketFraction: 0.12,
    minPocket: 10,
    sameWayBonus: 25,
    repeatedTraversalBonus: 8
  }
];

let selectedRouteProfileIndex = 1; // default to Balanced
let lastRouteProfileName = "";

function getActiveRouteProfile() {
  return ROUTE_PROFILES[selectedRouteProfileIndex] || ROUTE_PROFILES[1];
}

function cycleRouteProfile() {
  selectedRouteProfileIndex = (selectedRouteProfileIndex + 1) % ROUTE_PROFILES.length;
  const p = getActiveRouteProfile();
  showMessage(`Route style: ${p.label} (${p.description})`);
  redraw();
  openlayersmap.render();
}

function routeStyleButtonBounds() {
  return {
    x: 175,
    y: height - 60,
    w: 185,
    h: 40
  };
}

function drawRouteStyleButton() {
  if (!startnode) return;

  const routeReady =
    (bestroute && bestroute.waypoints && bestroute.waypoints.length > 0) ||
    (bestdistance !== Infinity && bestdistance > 0);

  // Once a route is ready, the next click should be export/summary, not changing the solved route.
  if (routeReady || navMode) return;

  const b = routeStyleButtonBounds();
  const p = getActiveRouteProfile();

  push();
  colorMode(RGB);
  fill(35, 35, 35, 220);
  stroke(255);
  strokeWeight(2);
  rect(b.x, b.y, b.w, b.h, 8);

  fill(255);
  noStroke();
  textAlign(CENTER, CENTER);
  textSize(12);
  textStyle(BOLD);
  text(`STYLE: ${p.label}`, b.x + b.w / 2, b.y + b.h / 2);
  pop();
}


// Map Initialization
const routePlannerBaseMap = new ol.layer.Group();

var openlayersmap = new ol.Map({
  target: "ol-map",

  // The app supplies its own controls and attribution in the header.
  controls: [],

  interactions: ol.interaction.defaults.defaults({
    mouseWheelZoom: false
  }).extend([
    new ol.interaction.MouseWheelZoom({
      constrainResolution: true,
      duration: 250
    })
  ]),

  layers: [
    routePlannerBaseMap
  ],

  view: new ol.View({
    center: ol.proj.fromLonLat([-76.88, 40.27]),
    zoom: 14
  })
});

olms.apply(
  routePlannerBaseMap,
  "route-planner-style.json"
).catch(function (error) {
  console.error(
    "Route-planner basemap failed to load:",
    error
  );
});
// --- ROAD AREA POLYGON SELECTION ---

const roadAreaSource = new ol.source.Vector();

const roadAreaLayer = new ol.layer.Vector({
  source: roadAreaSource,
  style: new ol.style.Style({
    fill: new ol.style.Fill({
      color: "rgba(0, 190, 255, 0.10)"
    }),
    stroke: new ol.style.Stroke({
      color: "rgba(0, 190, 255, 0.95)",
      width: 3,
      lineDash: [10, 6]
    })
  })
});

roadAreaLayer.setZIndex(20);
openlayersmap.addLayer(roadAreaLayer);

let roadAreaDrawInteraction = null;
let selectedRoadPolygon = null;
function setDoubleClickZoomActive(isActive) {
  openlayersmap.getInteractions().forEach(
    function (interaction) {
      if (
        interaction instanceof
        ol.interaction.DoubleClickZoom
      ) {
        interaction.setActive(isActive);
      }
    }
  );
}

function startRoadAreaDrawing() {
  // Clicking START OVER aborts the unfinished polygon.
  if (roadAreaDrawInteraction) {
    roadAreaDrawInteraction.abortDrawing();
    openlayersmap.removeInteraction(
      roadAreaDrawInteraction
    );
    roadAreaDrawInteraction = null;
  }

  roadAreaSource.clear();
  selectedRoadPolygon = null;

  // Give polygon clicks to OpenLayers.
  mapPanZoomMode = true;
  applyInputMode();
  setDoubleClickZoomActive(false);

  roadAreaDrawInteraction =
    new ol.interaction.Draw({
      source: roadAreaSource,
      type: "Polygon"
    });

  openlayersmap.addInteraction(
    roadAreaDrawInteraction
  );

  const drawButton =
    document.getElementById("draw-area-btn");

  if (drawButton) {
    drawButton.textContent = "START OVER";
  }

showMessage(
  "Draw the area • Delete: undo • Escape: cancel • Click the starting point to finish",
  true
);

  roadAreaDrawInteraction.once(
    "drawend",
    function (event) {
      selectedRoadPolygon =
        event.feature.getGeometry().clone();

      openlayersmap.removeInteraction(
        roadAreaDrawInteraction
      );

      roadAreaDrawInteraction = null;
	// Restore normal double-click zoom after this click finishes processing.
setTimeout(function () {
  setDoubleClickZoomActive(true);
}, 0);

      if (drawButton) {
        drawButton.textContent = "REDRAW AREA";
      }

      showMessage(
        "Area selected. Review it, then click LOAD ROADS."
      );
    }
  );
}

function cancelRoadAreaDrawing() {
  if (!roadAreaDrawInteraction) return;

  roadAreaDrawInteraction.abortDrawing();

  openlayersmap.removeInteraction(
    roadAreaDrawInteraction
  );

  roadAreaDrawInteraction = null;
	setDoubleClickZoomActive(true);
  roadAreaSource.clear();
  selectedRoadPolygon = null;

  const drawButton =
    document.getElementById("draw-area-btn");

  if (drawButton) {
    drawButton.textContent = "DRAW AREA";
  }

  showMessage("Area drawing canceled.");
}

function isRoadSegmentInsideSelectedArea(from, to) {
  if (!selectedRoadPolygon) return true;
  if (!from || !to) return false;

  const midpointLon = (from.lon + to.lon) / 2;
  const midpointLat = (from.lat + to.lat) / 2;

  const midpointCoordinate =
    ol.proj.fromLonLat([
      midpointLon,
      midpointLat
    ]);

  return selectedRoadPolygon.intersectsCoordinate(
    midpointCoordinate
  );
}

var canvas;
var mapHeight;
var windowX, windowY;
let txtoverpassQuery;
var OSMxml;
var numnodes, numways;

// Bounds & Data Arrays
var minlat = Infinity, maxlat = -Infinity, minlon = Infinity, maxlon = -Infinity;
var nodes = [], edges = []; // Combined into one declaration
var mapminlat, mapminlon, mapmaxlat, mapmaxlon;
var totaledgedistance = 0;
var closestnodetomouse = -1;
var closestedgetomouse = -1;
var startnode = null, currentnode = null;

// Operational Modes
var selectnodemode = 1,
    solveRESmode = 2,
    choosemapmode = 3,
    trimmodemode = 4,
    downloadGPXmode = 5,
    connectorMode = 6;

let connectorStartNode = null;
let connectorEndNode = null;
let connectorPreviewSegments = [];
let lifeMapVisitedCells = new Set();
let lifeMapLoaded = false;

var mode = choosemapmode; // START in Zoom/Pan mode
var debugsteps = 0;
var bestroute = null;
var bestarea;
var bestdoublingsup;


var showRoads = true;

var msgbckDiv, msgDiv, reportbckDiv, reportmsgDiv;
var margin;

var isTouchScreenDevice = false;
var totaluniqueroads;
// --- Way metadata + edge lookup (for cues / names) ---
let wayMetaById = new Map();   // wayid(string) -> { name, ref }
let nodeByOsmId = new Map();
let edgeByNodeKey = new Map(); // "u|v" (undirected) -> Edge

function getWayTag(wayEl, key) {
  const tags =
    wayEl.getElementsByTagName("tag");

  for (let i = 0; i < tags.length; i++) {
    if (
      tags[i].getAttribute("k") === key
    ) {
      return (
        tags[i].getAttribute("v") || ""
      );
    }
  }

  return "";
}

function getNodeId(node) {
  if (!node) return null;

  if (node.id != null) {
    return String(node.id);
  }

  if (node.nodeId != null) {
    return String(node.nodeId);
  }

  return null;
}

function getNodebyId(osmId) {
  if (
    osmId === undefined ||
    osmId === null
  ) {
    return null;
  }

  return (
    nodeByOsmId.get(String(osmId)) ||
    null
  );
}

function nodeKey(a, b) {
  const first =
    typeof a === "object"
      ? getNodeId(a)
      : a != null
        ? String(a)
        : null;

  const second =
    typeof b === "object"
      ? getNodeId(b)
      : b != null
        ? String(b)
        : null;

  if (!first || !second) {
    return null;
  }

  return first < second
    ? `${first}|${second}`
    : `${second}|${first}`;
}

function rebuildEdgeLookup() {
  edgeByNodeKey = new Map();

  for (const edge of edges) {
    if (
      !edge ||
      !edge.from ||
      !edge.to
    ) {
      continue;
    }

    const key =
      nodeKey(edge.from, edge.to);

    if (!key) continue;

    if (!edgeByNodeKey.has(key)) {
      edgeByNodeKey.set(key, edge);
    } else {
      const current =
        edgeByNodeKey.get(key);

      if (edge.distance < current.distance) {
        edgeByNodeKey.set(key, edge);
      }
    }
  }
}

function setup() {
    // 1) Optional geolocation centering
    if (navigator.geolocation) {
        navigator.geolocation.getCurrentPosition(
            function (position) {
                let userCoords = ol.proj.fromLonLat([
                    position.coords.longitude,
                    position.coords.latitude
                ]);
                openlayersmap.getView().setCenter(userCoords);
                openlayersmap.getView().setZoom(15);
            },
            function () {
                console.warn("Geolocation blocked or failed. Using default center.");
            },
            {
                enableHighAccuracy: true,
                timeout: 5000
            }
        );
    }

    // 2) Create p5 canvas to EXACTLY match map area (below header)
    // Make sure HEADER_H === header height (40 in your case)
    canvas = createCanvas(windowWidth, windowHeight - HEADER_H);
    canvas.position(0, HEADER_H);
    canvas.elt.style.pointerEvents = 'none';

    colorMode(HSB);
    noLoop();

    // 3) Initial app state
    mode = choosemapmode;
    margin = 0.05;

    // 4) Redraw canvas whenever OpenLayers renders
    openlayersmap.on('postrender', function () {
        redraw();
    });

    // 5) HARD-FORCE map div size (fixes 400px-wide bug)
    const mapEl = document.getElementById('ol-map');
    if (mapEl) {
        mapEl.style.width = window.innerWidth + "px";
        mapEl.style.height = (window.innerHeight - HEADER_H) + "px";
    }

    // 6) Force OpenLayers to re-measure after layout settles
    openlayersmap.updateSize();
    setTimeout(() => openlayersmap.updateSize(), 0);
    setTimeout(() => openlayersmap.updateSize(), 250);

	loadLifeMapGrid();

    console.log("Setup complete: map + canvas sizes forced.");
}



function setMode(newMode) {
  mode = newMode;
  applyInputMode();
  console.log(`Mode=${mode} | Input=${mapPanZoomMode ? "PAN/ZOOM" : "EDIT/TRIM"} | canvas.pointerEvents=${canvas.elt.style.pointerEvents}`);
}

function draw() {
  if (touches && touches.length > 0) isTouchScreenDevice = true;

  // Keep the canvas transparent over the OpenLayers map
  clear();

  // SAFETY: During resize / early lifecycle, these can be undefined briefly
  const safeEdges = Array.isArray(edges) ? edges : [];
  const safeNodes = Array.isArray(nodes) ? nodes : [];

  // 1. RENDER MAP DATA
  if (showRoads && safeEdges.length > 0) {
    showEdges();
  }
drawConnectorPreviewSegments();
  // 2. NODES / START HIGHLIGHT
  // Show nodes in BOTH selection and trimming modes.
  // Hover detection only runs when mode === selectnodemode (inside showNodes()).
  if (
  (mode === selectnodemode ||
   mode === trimmodemode ||
   mode === connectorMode) &&
  safeNodes.length > 0
) {
    showNodes();
  } else if (startnode) {
    drawStartNodeHighlight();
  }

  // 4. THE PATHS
drawManualConnectorPreview();
	
  renderRouteGraphics();

  // 5. THE INTERFACE (Always draw last)
  renderUIOverlays();

  // 6. MODAL OVERLAYS
  if (mode === downloadGPXmode) {
    showReportOut();
  }
}

/**
 * Handles all Route-related drawing
 */
function renderRouteGraphics() {
    // 1. Draw the current path (Rainbow/Active)
    if (currentroute) {
        // currentroute.show() internally handles its own HSB colors
        currentroute.show();
    }

    // 2. Draw the best route (White Ghost Path)
    if (bestroute) {
        push();
        // FORCE RGB mode so white (255,255,255) works as expected
        colorMode(RGB); 
        
        stroke(255, 255, 255, 120); // semi-transparent white
        strokeWeight(8);            // thicker so it sits "under" the rainbow
        
        // Use the route's built-in show method
        bestroute.show();
        pop();
    }
}

/**
 * Handles Stats Boxes and Toolbars
 */

function renderUIOverlays() {
  if (Array.isArray(edges) && edges.length > 0) {
    drawMapLegend();
  }

  // 1) MAP PREPARATION STATS (Selection / Trimming)
  if (mode === trimmodemode || mode === selectnodemode) {
    // --- Current selected-road length (this is the lower bound) ---
    let liveDistM = getLiveTotalDistance(); // meters
    let displayDist =
      (liveDistM / 1609.344).toFixed(2) + " mi";

    // --- Quick “likely final” estimate based on graph shape ---
    // This is NOT a solve; it's a heuristic driven by: dead ends, odd nodes, and cycle signal.
    let deadEnds = 0;
    let odd = 0;

    if (nodes && nodes.length > 0) {
      for (let i = 0; i < nodes.length; i++) {
        const deg = (nodes[i].edges ? nodes[i].edges.length : 0);
        if (deg === 1) deadEnds++;
        if (deg % 2 !== 0) odd++;
      }
    }

    // cycleSignal low => more "tree-ish" => repeats more unavoidable
    const cycleSignal = (edges ? edges.length : 0) - (nodes ? nodes.length : 0) + 1;

    // Penalty model (tuned to be conservative, not scary)
    // - dead ends add repeat pressure
    // - odd nodes add some repeat pressure
    // - very low cycleSignal adds extra repeat pressure
    let penalty = 0.06; // baseline 6%
    penalty += 0.010 * deadEnds;     // +1.0% per dead end
    penalty += 0.002 * odd;          // +0.2% per odd node

    if (cycleSignal <= 3) penalty += 0.18;  // very tree-ish
    else if (cycleSignal <= 8) penalty += 0.10;

    // Clamp to keep it reasonable
    penalty = Math.max(0.06, Math.min(0.65, penalty));

    // Turn one “penalty” into a range (low/high)
    const lowM = liveDistM * (1 + penalty * 0.80);
    const highM = liveDistM * (1 + penalty * 1.80);

    // Display in miles (runner-friendly) + keep km if you want
    const toMiles = (m) => m / 1609.344;
    const estStr = `Est Final: ${toMiles(lowM).toFixed(1)}–${toMiles(highM).toFixed(1)} mi`;

    drawStatsBox(
      "MAP PREPARATION",
      `Total Road (min): ${displayDist}`,
      estStr,
      mode === trimmodemode ? "TRIMMING ACTIVE" : "SELECT START NODE"
    );
  }

  // 2) ROUTE READY / EXPORT FLOW
  if (bestroute && bestroute.waypoints && bestroute.waypoints.length > 0) {
    drawSolverToggleButton();
  } else if (startnode) {
    drawSolverToggleButton();
    drawRouteStyleButton();
  }
}

function drawMapLegend() {
  const x = Math.max(10, width - 175), y = Math.max(10, height - 166);
  push();
  colorMode(RGB);
  noStroke();
  fill('#132131');
  rect(x, y, 160, 132, 10);
  textAlign(LEFT, CENTER);
  textSize(12);
  function sample(offset, label, color, dashed = false) {
    stroke(color);
    strokeWeight(streetInk.width);
    if (dashed) drawingContext.setLineDash([5,5]);
    line(x+15, y+offset, x+41, y+offset);
    drawingContext.setLineDash([]);
    noStroke();
    fill('#f8fafc');
    text(label, x+52, y+offset);
  }
  if (lifeMapLoaded) {
    sample(19,'Already run',streetInk.run);
    sample(42,'Unrun',streetInk.unrun);
  } else {
    sample(19,'Roads','#94a3b8');
    text('History unavailable', x+14, y+42);
  }
  sample(65,'Optional path','#10b981',true);
  selectableNodeStyle();
  ellipse(x+28, y+89, 7,7);
  noStroke();
  fill('#fff'); text('Selectable node',x+52,y+89);
  fill('#22c55e'); stroke('#fff'); strokeWeight(1); ellipse(x+28, y+112, 10,10);
  noStroke(); fill('#fff'); text('Start point',x+52,y+112);
  pop();
}

// Helper to draw the Start/Stop button at the bottom
function drawSolverToggleButton() {
    push();
    colorMode(RGB);

    let btnW = 140;
    let btnH = 40;
    let btnX = 20;
    let btnY = height - 60;

    // Render only (NO click logic here)
    fill(navMode ? color(255, 50, 50) : color(50, 200, 50));
    stroke(255);
    strokeWeight(2);
    rect(btnX, btnY, btnW, btnH, 8);

    fill(255);
    noStroke();
    textAlign(CENTER, CENTER);
    textSize(14);
    textStyle(BOLD);
    text(navMode ? "STOP SOLVER" : "START SOLVER", btnX + btnW / 2, btnY + btnH / 2);

    pop();
}

// --- UI HELPER FUNCTIONS ---

function drawStatsBox(title, line1, line2, line3) {
    push();
    // 1. Force RGB for UI elements
    colorMode(RGB); 
    
    // 2. Background Box (Black with 180 alpha)
    fill(0, 0, 0, 180); 
    noStroke();
    rect(10, 10, 210, 95, 8); // Slightly rounded corners (8) look more modern

    // 3. Text Styling
    fill(255);
    textAlign(LEFT, TOP);
    
    // Title
    textSize(14);
    textStyle(BOLD);
    text(title, 20, 20);
    
    // Stats Lines
    textStyle(NORMAL);
    textSize(13); // Slightly smaller for lines to create hierarchy
    text(line1, 20, 42);
    text(line2, 20, 58);
    text(line3, 20, 74); 
    
    pop();
}

function drawToolbar() {
  push();
  colorMode(RGB);

  const pillW = 180;
  const pillH = 28;

  // Place it just below the header, centered (adjust if you want)
  const x = (width / 2) - (pillW / 2);
  const y = 8; // inside the canvas area (canvas starts below header)

  // Background pill
  fill(0, 0, 0, 190);
  noStroke();
  rect(x, y, pillW, pillH, 8);

  // Text
  fill(255);
  textAlign(CENTER, CENTER);
  textSize(12);
  textStyle(BOLD);
  text(`MODE: ${mapPanZoomMode ? "PAN/ZOOM" : "TRIM/EDIT"}`, x + pillW / 2, y + pillH / 2);

  pop();
}

function addAutomaticPathRoadHops(
  maxDistanceMeters = 12
) {
  const activeEdgeSet = new Set(edges);

  // Only loose path endpoints are eligible.
  // This prevents a parallel path from connecting
  // repeatedly along the same road.
  const pathEndpoints = nodes.filter(node => {
    if (
      !node ||
      !Array.isArray(node.edges)
    ) {
      return false;
    }

    let optionalCount = 0;
    let requiredCount = 0;

    for (const edge of node.edges) {
      if (
        !edge ||
        !activeEdgeSet.has(edge)
      ) {
        continue;
      }

      if (edge.isOptionalConnector) {
        optionalCount++;
      } else {
        requiredCount++;
      }
    }

    return (
      optionalCount === 1 &&
      requiredCount === 0
    );
  });

  function closestPointOnRoad(
    pathNode,
    roadEdge
  ) {
    const metersPerDegreeLat = 111320;

    const metersPerDegreeLon =
      111320 *
      Math.max(
        0.2,
        Math.cos(
          pathNode.lat *
          Math.PI /
          180
        )
      );

    const ax =
      (roadEdge.from.lon - pathNode.lon) *
      metersPerDegreeLon;

    const ay =
      (roadEdge.from.lat - pathNode.lat) *
      metersPerDegreeLat;

    const bx =
      (roadEdge.to.lon - pathNode.lon) *
      metersPerDegreeLon;

    const by =
      (roadEdge.to.lat - pathNode.lat) *
      metersPerDegreeLat;

    const dx = bx - ax;
    const dy = by - ay;

    const lengthSquared =
      dx * dx + dy * dy;

    let fraction = 0;

    if (lengthSquared > 0) {
      fraction =
        -(ax * dx + ay * dy) /
        lengthSquared;

      fraction = Math.max(
        0,
        Math.min(1, fraction)
      );
    }

    const closestX =
      ax + fraction * dx;

    const closestY =
      ay + fraction * dy;

    return {
      distance: Math.hypot(
        closestX,
        closestY
      ),

      lat:
        pathNode.lat +
        closestY / metersPerDegreeLat,

      lon:
        pathNode.lon +
        closestX / metersPerDegreeLon,

      distanceFromStart:
        Math.hypot(
          closestX - ax,
          closestY - ay
        ),

      distanceFromEnd:
        Math.hypot(
          closestX - bx,
          closestY - by
        )
    };
  }

  function unlinkEdge(edge) {
    for (const node of [
      edge.from,
      edge.to
    ]) {
      if (
        !node ||
        !Array.isArray(node.edges)
      ) {
        continue;
      }

      const index =
        node.edges.indexOf(edge);

      if (index !== -1) {
        node.edges.splice(index, 1);
      }
    }
  }

  function copyRoadProperties(
    original,
    replacement
  ) {
    replacement.isOptionalConnector = false;
    replacement.traveled =
      original.traveled;

    replacement.newRoadValue =
      original.traveled
        ? 0
        : replacement.distance;
  }

  let hopCount = 0;
  let splitCount = 0;

  for (const pathNode of pathEndpoints) {
    let best = null;

    // Find the nearest point on any normal road.
    for (const roadEdge of edges) {
      if (
        !roadEdge ||
        roadEdge.isOptionalConnector ||
        !roadEdge.from ||
        !roadEdge.to
      ) {
        continue;
      }

      const candidate =
        closestPointOnRoad(
          pathNode,
          roadEdge
        );

      if (
        !best ||
        candidate.distance <
          best.distance
      ) {
        best = {
          ...candidate,
          roadEdge
        };
      }
    }

    if (
      !best ||
      best.distance >
        maxDistanceMeters
    ) {
      continue;
    }

    const roadEdge = best.roadEdge;
    let roadNode = null;

    // Use an existing road node when the
    // connection is near its endpoint.
    if (best.distanceFromStart <= 1) {
      roadNode = roadEdge.from;
    } else if (
      best.distanceFromEnd <= 1
    ) {
      roadNode = roadEdge.to;
    } else {
      // The connection lands between road nodes,
      // so split the road at that exact location.
      const originalIndex =
        edges.indexOf(roadEdge);

      if (originalIndex === -1) {
        continue;
      }

      edges.splice(originalIndex, 1);
      unlinkEdge(roadEdge);

      roadNode = new Node(
        `auto-hop-node-${Date.now()}-${splitCount}`,
        best.lat,
        best.lon
      );

      nodes.push(roadNode);

      nodeByOsmId.set(
        String(roadNode.nodeId),
        roadNode
      );

      const firstHalf = new Edge(
        roadEdge.from,
        roadNode,
        roadEdge.wayid,
        roadEdge.name,
        roadEdge.ref
      );

      const secondHalf = new Edge(
        roadNode,
        roadEdge.to,
        roadEdge.wayid,
        roadEdge.name,
        roadEdge.ref
      );

      copyRoadProperties(
        roadEdge,
        firstHalf
      );

      copyRoadProperties(
        roadEdge,
        secondHalf
      );

      edges.push(
        firstHalf,
        secondHalf
      );

      totaledgedistance +=
        firstHalf.distance +
        secondHalf.distance -
        roadEdge.distance;

      splitCount++;
    }

    const shortHop = new Edge(
      pathNode,
      roadNode,
      `auto-path-hop-${Date.now()}-${hopCount}`,
      "Automatic path connection",
      ""
    );

    shortHop.isOptionalConnector = true;
    shortHop.isProximityConnector = true;
    shortHop.traveled = true;
    shortHop.newRoadValue = 0;

    // Ensure coincident-but-separate OSM nodes
    // still form a usable graph connection.
    shortHop.distance =
      Math.max(
        shortHop.distance,
        0.01
      );

    edges.push(shortHop);
    hopCount++;
  }

  resetEdges();

  console.log(
    `Automatic path connections: ${hopCount}`
  );

  return hopCount;
}

// Same eligibility rules for discovery and for building the running graph.
const namedRoadFilter = `
    ["highway"]
    ["name"]
    ["highway"!~"^(bridleway|bus_guideway|bus_stop|busway|construction|corridor|cycleway|elevator|escape|footway|motorway|motorway_junction|motorway_link|path|platform|proposed|raceway|razed|rest_area|services|steps|via_ferrata)$"]
    ["access"!~"^(no|customers|permit|private)$"]
    ["indoor"!~"^(area|column|corridor|door|level|room|wall|yes)$"]
    ["service"!~"^(drive-through|driveway|parking_aisle)$"]
    ["foot"!~"no"]
    ["area"!~"yes"]
    ["motorroad"!~"yes"]
    ["toll"!~"yes"];`;

function getOverpassData() {
  // Require a completed polygon.
  if (roadAreaDrawInteraction) {
    showMessage("Finish the polygon before loading roads.");
    return;
  }

  if (!selectedRoadPolygon) {
    showMessage("Click DRAW AREA and finish a polygon first.");
    return;
  }

  // Convert the polygon's bounding box from map coordinates
  // to latitude/longitude for the Overpass request.
  const extent = ol.proj.transformExtent(
    selectedRoadPolygon.getExtent(),
    "EPSG:3857",
    "EPSG:4326"
  );

  let dataminlon = extent[0];
  let dataminlat = extent[1];
  let datamaxlon = extent[2];
  let datamaxlat = extent[3];

  // Preserve these globals for the rest of the application.
  mapminlat = dataminlat;
  mapminlon = dataminlon;
  mapmaxlat = datamaxlat;
  mapmaxlon = datamaxlon;

  // Safety guard against an excessively large Overpass request.
  let area =
    (datamaxlat - dataminlat) *
    (datamaxlon - dataminlon);

  if (area > 0.02) {
    showMessage("The selected area is too large. Draw a smaller polygon.");
    return;
  }

  showMessage("Loading roads inside the selected area...");

  canvas.position(0, HEADER_H);

  // Reset the previous road graph and route state.
  startnode = null;
  currentnode = null;
  currentroute = null;
  bestroute = null;
  bestdistance = Infinity;

  navMode = false;
  solverRunning = false;

  totaledgedistance = 0;
  totalRoadsDist = 0;
  totaluniqueroads = 0;
  showRoads = true;

  deletedEdgesStack = [];
  nodes = [];
  edges = [];
  nodeByOsmId = new Map();

// 2. Build Overpass query (POST)
const includePathsCheckbox =
  document.getElementById("include-paths-checkbox");

const includePaths =
  includePathsCheckbox &&
  includePathsCheckbox.checked;

// Paths and footways usually have no name, so they need
// their own query without the ["name"] requirement.
const optionalPathQuery = includePaths
  ? `
  way(${dataminlat},${dataminlon},${datamaxlat},${datamaxlon})
    ["highway"~"^(path|footway)$"]
    ["access"!~"^(no|private)$"]
    ["foot"!~"no"]
    ["area"!~"yes"];`
  : "";

let overpassquery = `
[out:xml][timeout:30];
(
  way(${dataminlat},${dataminlon},${datamaxlat},${datamaxlon})
    ${namedRoadFilter}

  ${optionalPathQuery}
);
(._;>;);
out;
`;

  // 3. Execute Overpass query via POST
  runOverpassQuery(
    overpassquery,
    function (responseText) {
      let parser = new DOMParser();
      OSMxml = parser.parseFromString(responseText, "text/xml");

      let XMLnodes = OSMxml.getElementsByTagName("node");
      let XMLways = OSMxml.getElementsByTagName("way");

      if (XMLways.length === 0) {
        showMessage("No named roads found. Zoom in and try again.");

        // Re-show ingest panel so user can retry
        const panel = document.getElementById("ui-panel");
        if (panel) panel.style.display = "block";

        setMode(choosemapmode);
        return;
      }

      numnodes = XMLnodes.length;
      numways = XMLways.length;

      minlat = Infinity; maxlat = -Infinity;
      minlon = Infinity; maxlon = -Infinity;

      // 4. Parse Nodes
      for (let i = 0; i < numnodes; i++) {
        let lat = parseFloat(XMLnodes[i].getAttribute("lat"));
        let lon = parseFloat(XMLnodes[i].getAttribute("lon"));
        let id  = XMLnodes[i].getAttribute("id");

        minlat = min(minlat, lat);
        maxlat = max(maxlat, lat);
        minlon = min(minlon, lon);
        maxlon = max(maxlon, lon);

        const node =
  new Node(id, lat, lon);

nodes.push(node);

nodeByOsmId.set(
  String(id),
  node
);
      }

      // --- NEW: build way metadata map (name/ref) ---
      wayMetaById = new Map();
      for (let i = 0; i < numways; i++) {
        const wayEl = XMLways[i];
        const wayid = String(wayEl.getAttribute("id"));
        const name = getWayTag(wayEl, "name");
        const ref  = getWayTag(wayEl, "ref"); // optional route number
        wayMetaById.set(wayid, { name, ref });
      }

// 5. Parse Ways → Edges
// Keep only road segments whose midpoint is inside the polygon.
const usedNodes = new Set();

for (let i = 0; i < numways; i++) {
  let wayid =
    String(XMLways[i].getAttribute("id"));
	  const highway =
    getWayTag(XMLways[i], "highway");

  const isOptionalConnector =
    highway === "path" ||
    highway === "footway";

  let nds =
    XMLways[i].getElementsByTagName("nd");

  const meta =
    wayMetaById.get(wayid) ||
    { name: "", ref: "" };

  for (let j = 0; j < nds.length - 1; j++) {
    let from =
      getNodebyId(
        nds[j].getAttribute("ref")
      );

    let to =
      getNodebyId(
        nds[j + 1].getAttribute("ref")
      );

    if (
      from &&
      to &&
      isRoadSegmentInsideSelectedArea(from, to)
    ) {
      let edge =
        new Edge(
          from,
          to,
          wayid,
          meta.name,
          meta.ref
        );

          edge.isOptionalConnector =
        isOptionalConnector;

      if (isOptionalConnector) {
        // Paths are available to the solver but are not
        // required roads and do not affect LifeMap totals.
        edge.traveled = true;
        edge.newRoadValue = 0;
      } else {
        edge.traveled =
          isLifeMapEdgeVisited(edge);

        edge.newRoadValue =
          edge.traveled ? 0 : edge.distance;

        totaledgedistance += edge.distance;
      }

      edges.push(edge);

      usedNodes.add(from);
      usedNodes.add(to);
    }
  }
}

// Remove nodes belonging only to roads outside the polygon.
nodes = nodes.filter(
  node => usedNodes.has(node)
);

if (edges.length === 0) {
  showMessage("No eligible roads were found inside the polygon.");
  setMode(choosemapmode);
  return;
}
// Connect loose path endpoints to nearby roads.
if (includePaths) {
  addAutomaticPathRoadHops(12);
}
const requiredRoadEdges =
  edges.filter(e => !e.isOptionalConnector);

totalRoadsDist = totaledgedistance;
totaluniqueroads = requiredRoadEdges.length;
		const traveledCount = edges.filter(e => e.traveled === true).length;
const untraveledCount = edges.length - traveledCount;

console.log(
  "LifeMap match:",
  traveledCount,
  "traveled segments,",
  untraveledCount,
  "untraveled segments"
);

      // --- NEW: allow lookup of edges by node pair for cue generation ---
      rebuildEdgeLookup();
	  // The boundary is no longer needed after successful filtering.
roadAreaSource.clear();
selectedRoadPolygon = null;

// Area selection is complete. Restart the app to choose a new area.
const drawAreaButton =
  document.getElementById("draw-area-btn");

const loadRoadsButton =
  document.getElementById("ingest-btn");

if (drawAreaButton) {
  drawAreaButton.style.display = "none";
}

if (loadRoadsButton) {
  loadRoadsButton.style.display = "none";
}

      // 6. Wake up UI
      setMode(selectnodemode);

      // 🔎 DIAGNOSTIC #1: graph degrees right after ingest
      logDegreeHistogram("after overpass ingest");

      showMessage("Click a node to set Start");

      // Force immediate draw (prevents “roads appear only after zoom”)
      redraw();

      console.log(`Loaded ${edges.length} road segments`);
    },
    function (err) {
      console.error("Overpass failed:", err);
      showMessage("Overpass failed (zoom in more and try again).");

      // Re-show ingest panel so user can retry
      const panel = document.getElementById("ui-panel");
      if (panel) panel.style.display = "block";

      setMode(choosemapmode);
    }
  );
}

function selectableNodeStyle() {
  fill('#334155');
  stroke('#ffffff');
  strokeWeight(1);
}

function showNodes() {
  if (!nodes || nodes.length === 0) return;

  push();
  colorMode(RGB);

  closestnodetomouse = -1;

  let closestDist = 15;
  let winner = null;
  let winnerPix = null;

  // Draw the selected route start node in green
  if (startnode) {
    const startCoord = ol.proj.fromLonLat([
      startnode.lon,
      startnode.lat
    ]);

    const startPix = openlayersmap.getPixelFromCoordinate(startCoord);

    if (startPix) {
      fill(0, 255, 0);
      stroke(255);
      strokeWeight(2);
      ellipse(startPix[0], startPix[1], 15, 15);
    }
  }

  // Show road nodes while:
  // - choosing the route start
  // - trimming streets
  // - choosing connector endpoints
  if (
    mode === selectnodemode ||
    mode === trimmodemode ||
    mode === connectorMode
  ) {
    selectableNodeStyle();
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];

      const coord = ol.proj.fromLonLat([
        n.lon,
        n.lat
      ]);

      const pix = openlayersmap.getPixelFromCoordinate(coord);

      // Skip off-screen nodes
      if (
        !pix ||
        pix[0] < 0 ||
        pix[0] > width ||
        pix[1] < 0 ||
        pix[1] > height
      ) {
        continue;
      }

      // Keep the green start marker visible without changing hit testing.
      if (n !== startnode) ellipse(pix[0], pix[1], 6, 6);

      // Find the closest node while choosing either:
      // - the normal start node
      // - a connector endpoint
      if (
        mode === selectnodemode ||
        mode === connectorMode
      ) {
        const d = dist(
          pix[0],
          pix[1],
          mouseX,
          mouseY
        );

        if (d < closestDist) {
          closestDist = d;
          winner = n;
          winnerPix = pix;
        }
      }
    }
  }

  // Highlight the closest selectable node in yellow
  if (winner && winnerPix) {
    closestnodetomouse = winner;

    noFill();
    stroke(255, 255, 0);
    strokeWeight(3);
    ellipse(
      winnerPix[0],
      winnerPix[1],
      14,
      14
    );
  }

  pop();
}
function drawConnectorPreviewSegments() {
  if (!window.connectorOSMxml) return;

  // Build the preview segments once after each path search
  if (connectorPreviewSegments.length === 0) {
    const xml = window.connectorOSMxml;

    const xmlNodes = xml.getElementsByTagName("node");
    const xmlWays = xml.getElementsByTagName("way");

    const osmNodeById = new Map();

    // Save each downloaded OSM node by its ID
    for (let i = 0; i < xmlNodes.length; i++) {
      const nodeElement = xmlNodes[i];

      const id = String(nodeElement.getAttribute("id"));
      const lat = parseFloat(nodeElement.getAttribute("lat"));
      const lon = parseFloat(nodeElement.getAttribute("lon"));

      if (
        id &&
        Number.isFinite(lat) &&
        Number.isFinite(lon)
      ) {
        osmNodeById.set(id, {
          lat: lat,
          lon: lon
        });
      }
    }

    // Convert each downloaded OSM way into visible line segments
    for (let i = 0; i < xmlWays.length; i++) {
      const wayElement = xmlWays[i];
      const nodeReferences =
        wayElement.getElementsByTagName("nd");

      for (let j = 0; j < nodeReferences.length - 1; j++) {
        const fromId =
          String(nodeReferences[j].getAttribute("ref"));

        const toId =
          String(nodeReferences[j + 1].getAttribute("ref"));

        const fromPoint = osmNodeById.get(fromId);
        const toPoint = osmNodeById.get(toId);

        if (!fromPoint || !toPoint) continue;

        connectorPreviewSegments.push({
          from: fromPoint,
          to: toPoint
        });
      }
    }

    console.log(
      "Connector preview segments:",
      connectorPreviewSegments.length
    );
  }

  if (connectorPreviewSegments.length === 0) return;

  push();
  colorMode(RGB);

  // Bright dashed cyan preview
  stroke(0, 230, 255, 230);
  strokeWeight(6);
  noFill();

  if (
    drawingContext &&
    typeof drawingContext.setLineDash === "function"
  ) {
    drawingContext.setLineDash([10, 8]);
  }

  for (let i = 0; i < connectorPreviewSegments.length; i++) {
    const segment = connectorPreviewSegments[i];

    const fromCoordinate = ol.proj.fromLonLat([
      segment.from.lon,
      segment.from.lat
    ]);

    const toCoordinate = ol.proj.fromLonLat([
      segment.to.lon,
      segment.to.lat
    ]);

    const fromPixel =
      openlayersmap.getPixelFromCoordinate(fromCoordinate);

    const toPixel =
      openlayersmap.getPixelFromCoordinate(toCoordinate);

    if (!fromPixel || !toPixel) continue;

    line(
      fromPixel[0],
      fromPixel[1],
      toPixel[0],
      toPixel[1]
    );
  }

  // Prevent other map lines from becoming dashed
  if (
    drawingContext &&
    typeof drawingContext.setLineDash === "function"
  ) {
    drawingContext.setLineDash([]);
  }

  pop();
}
function drawManualConnectorPreview() {
  if (!connectorStartNode || !connectorEndNode) return;

  const startCoord = ol.proj.fromLonLat([
    connectorStartNode.lon,
    connectorStartNode.lat
  ]);

  const endCoord = ol.proj.fromLonLat([
    connectorEndNode.lon,
    connectorEndNode.lat
  ]);

  const startPixel =
    openlayersmap.getPixelFromCoordinate(startCoord);

  const endPixel =
    openlayersmap.getPixelFromCoordinate(endCoord);

  if (!startPixel || !endPixel) return;

  push();
  colorMode(RGB);

  stroke(0, 230, 255);
  strokeWeight(6);

  drawingContext.setLineDash([10, 8]);

  line(
    startPixel[0],
    startPixel[1],
    endPixel[0],
    endPixel[1]
  );

  drawingContext.setLineDash([]);

  pop();
}

// One palette for the planner, legend and drive-time preview.
const streetInk = { run: '#2065b4', unrun: '#e36112', unknown: '#64748b', width: 4 };

// Read-only preview: never assign to the solver's nodes, edges or polygon.
function createStreetPreview(map, driveLayer, driveSource, el) {
  const roads = new ol.source.Vector({wrapX:false});
  const overlay = new ol.layer.Vector({source:roads, zIndex:15});
  map.addLayer(overlay);
  el('blue').style.background = streetInk.run;
  el('orange').style.background = streetInk.unrun;
  let job = null, hasPreview = false;
  function visible() {
    overlay.setVisible(driveLayer.getVisible());
    el('results').hidden = !hasPreview || !driveLayer.getVisible();
  }
  function clear() {
    if (job) job.abort();
    job = null;
    hasPreview = false;
    roads.clear();
    el('list').replaceChildren();
    el('fold').hidden = true;
    el('scan').disabled = false;
    el('scan').textContent = 'Find unrun streets';
    el('reset').textContent = 'Clear preview';
    visible();
  }
  function fold(collapsed) {
    el('list').hidden = el('hint').hidden = collapsed;
    el('fold').textContent = collapsed ? 'Show list' : 'Collapse';
  }
  function message(summary, hint = '') {
    hasPreview = true;
    el('summary').textContent = summary;
    el('hint').textContent = hint;
    fold(false);
    visible();
  }
  el('reset').onclick = clear;
  el('fold').onclick = () => fold(!el('list').hidden);
  function lineStyle(color, width, zIndex) {
    return new ol.style.Style({zIndex, stroke:new ol.style.Stroke({
      color, width, lineCap:'round', lineJoin:'round'
    })});
  }
  function display(lines, clusters, limits) {
    const outline = new ol.Feature(ol.geom.Polygon.fromExtent(limits));
    outline.setStyle(new ol.style.Style({stroke:new ol.style.Stroke({
      color:'#475569', width:1.5, lineDash:[5,6]
    })}));
    roads.addFeature(outline);
    const features = [];
    for (const kind of ['run','unrun']) {
      if (!lines[kind].length) continue;
      const styles = [lineStyle('#ffffffed',streetInk.width+2,0),
        lineStyle(streetInk[kind],streetInk.width,kind === 'run' ? 1 : 2)];
      // Index small groups of segments for zoomed-in rendering.
      for (let i=0; i<lines[kind].length; i+=16) {
        const feature = new ol.Feature(new ol.geom.MultiLineString(lines[kind].slice(i,i+16)));
        feature.setStyle(styles);
        features.push(feature);
      }
    }
    roads.addFeatures(features);
    clusters.forEach((group,i) => {
      const number = String(i+1);
      const pin = new ol.Feature(new ol.geom.Point(group.point));
      pin.setStyle(new ol.style.Style({zIndex:4, image:new ol.style.Circle({
        radius:12,fill:new ol.style.Fill({color:'#172b40'}),
        stroke:new ol.style.Stroke({color:'#fff',width:2})
      }),text:new ol.style.Text({text:number,font:'bold 13px sans-serif',fill:new ol.style.Fill({color:'#fff'})})}));
      roads.addFeature(pin);
      const button = document.createElement('button');
      const label = document.createElement('span'), miles = document.createElement('b');
      label.textContent = number + '. ' + group.name;
      miles.textContent = (group.meters/1609.344).toFixed(1) + ' mi';
      button.append(label,miles);
      button.onclick = () => {
        fold(true);
        map.getView().fit(group.extent,{padding:[95,55,50,55],maxZoom:17});
      };
      el('list').append(button);
    });
    const total = lines.unrun.length + lines.run.length;
    message(!total ? 'No eligible streets here.' : !lines.unrun.length ?
      'All matched streets here have been run.' : clusters.length ?
      'Most unrun miles in the scanned area' : 'Only short or isolated unrun streets here.',
      'Inside the drive boundary and dashed scan box. Ranked by estimated unrun street miles per 1 km square, not route length. Pan and scan again to explore.');
    el('fold').hidden = !clusters.length;
    el('scan').textContent = 'Scan this view';
    map.getView().fit(limits,{padding:[70,28,36,28],maxZoom:16});
  }

  async function scan() {
    if (job) return;
    clear();
    if (mode !== choosemapmode || roadAreaDrawInteraction) {
      return message('Finish drawing or restart before scanning.');
    }
    if (!lifeMapLoaded || !lifeMapVisitedCells.size) {
      return message('Run history not ready.', 'Try again shortly. If this persists, reload the page.');
    }
    const polygons = driveSource.getFeatures().map(f=>f.getGeometry())
      .filter(g=>['Polygon','MultiPolygon'].includes(g.getType()));
    if (!polygons.length) return message('Show a drive area first.');
    const view = map.getView(), center = view.getCenter();
    const scale = ol.proj.getPointResolution(view.getProjection(),1,center,'m');
    const half = 3000 / scale;
    const limits = ol.extent.getIntersection(view.calculateExtent(map.getSize()),
      [center[0]-half,center[1]-half,center[0]+half,center[1]+half]);
    if (!polygons.some(p=>p.intersectsExtent(limits))) {
      return message('Pan inside the shaded drive area and scan again.');
    }
    const [w,s,e,n] = ol.proj.transformExtent(limits,'EPSG:3857','EPSG:4326');
    const hosts = ['https://overpass.private.coffee/api/interpreter',
      'https://maps.vk.com/osm/tools/overpass/api/interpreter'];
    if (s>=24 && n<=50 && w>=-125 && e<=-66) hosts.unshift('https://ovp.dresel.systems/api-na/interpreter');
    const query = '[out:json][timeout:24];way('+[s,w,n,e].join(',')+')'+namedRoadFilter+'out geom;';
    const controller = new AbortController();
    job = controller;
    el('scan').disabled = true;
    el('reset').textContent = 'Cancel';
    message('Checking streets within your drive time…','Scanning up to 6 × 6 km around the center of the map.');
    try {
      let ways;
      for (const host of hosts) {
        if (job !== controller) return;
        const attempt = new AbortController();
        const abort = () => attempt.abort();
        controller.signal.addEventListener('abort',abort);
        const timer = setTimeout(abort,30000);
        try {
          const response = await fetch(host,{method:'POST',signal:attempt.signal,
            body:new URLSearchParams({data:query})});
          if (!response.ok) continue;
          const data = await response.json();
          if (!data.remark && Array.isArray(data.elements)) { ways=data.elements; break; }
        } catch { /* Try the next host unless canceled. */ }
        finally {clearTimeout(timer);controller.signal.removeEventListener('abort',abort);}
      }
      if (job !== controller) return;
      if (!ways) return message('Street data unavailable. Try scanning again.');
      message('Comparing streets with your run history…');
      const lines = {run:[], unrun:[]}, groups = new Map(), seen = new Set();
      const cellSize = 1000 / scale;
      let lastYield = performance.now();
      for (const way of ways) {
        if (job !== controller) return;
        if (performance.now()-lastYield > 18) {
          await new Promise(resolve=>setTimeout(resolve,0));
          if (job !== controller) return;
          lastYield = performance.now();
        }
        if (!way.tags?.name || !way.geometry || !way.nodes) continue;
        for (let i=1;i<way.geometry.length;i++) {
          const from = way.geometry[i-1], to = way.geometry[i];
          if (!from || !to) continue;
          const id = nodeKey(way.nodes[i-1],way.nodes[i]);
          if (!id || seen.has(id)) continue;
          seen.add(id);
          const a = ol.proj.fromLonLat([from.lon,from.lat]), b = ol.proj.fromLonLat([to.lon,to.lat]);
          if (!ol.extent.intersectsSegment(limits,a,b)) continue;
          const distance = ol.sphere.getDistance([from.lon,from.lat],[to.lon,to.lat]);
          if (!(distance>0)) continue;
          const kind = isLifeMapEdgeVisited({from,to,distance}) ? 'run' : 'unrun';
          const steps = Math.ceil(distance/12);
          const point = t => [a[0]+t*(b[0]-a[0]), a[1]+t*(b[1]-a[1])];
          const inside = pt => ol.extent.containsCoordinate(limits,pt) &&
            polygons.some(p=>p.intersectsCoordinate(pt));
          // Sample short sections, rather than counting an entire long street
          // because one end crosses the drive boundary. Respect polygon holes.
          let section = null;
          for (let j=0;j<steps;j++) {
            const mid = point((j+.5)/steps);
            if (!inside(mid)) { section = null; continue; }
            let left=point(j/steps), right=point((j+1)/steps);
            if (!inside(left)) left=mid;
            if (!inside(right)) right=mid;
            if (left===right) { section = null; continue; }
            // Adjacent samples on the same straight segment share one stroke.
            if (section && left!==mid) section[1] = right;
            else { section = [left,right]; lines[kind].push(section); }
            if (right===mid) section = null;
            if (kind==='run') continue;
            const key = mid.map(v=>Math.floor(v/cellSize)).join(',');
            if (!groups.has(key)) groups.set(key,{meters:0, names:new Map(), extent:ol.extent.createEmpty()});
            const group = groups.get(key);
            const length = distance/steps * ((left===mid || right===mid) ? .5 : 1);
            group.meters+=length;
            ol.extent.extendCoordinate(group.extent,mid);
            const name = way.tags.name;
            const count = (group.names.get(name)||0)+length;
            group.names.set(name,count);
            if (count > (group.longest||0)) Object.assign(group,{name,point:mid,longest:count});
          }
        }
      }
      const clusters = [...groups.values()].filter(g=>g.names.size>=2 && g.meters>=400)
        .sort((a,b)=>b.meters-a.meters).slice(0,5);
      if (job === controller) display(lines,clusters,limits);
    } catch (error) {
      if (job === controller) {
        console.warn('Street preview failed',error);
        message('Could not build the preview. Try a smaller view.');
      }
    } finally {
      if (job===controller) {
        job=null;
        el('scan').disabled=false;
        el('reset').textContent='Clear preview';
      }
    }
  }
  el('scan').onclick=scan;
  return {clear,visible,beforePlanning(button) {
    if (button === 'ingest-btn' || job) clear();
    else if (button === 'draw-area-btn' && hasPreview) fold(true);
  }};
}

function showEdges() {
  let nearest = Infinity;
  const ctx = drawingContext;
  const groups = { run: [], unrun: [], unknown: [], path: [] };
  const positions = new Map();
  function pixel(node) {
    if (!positions.has(node)) {
      positions.set(node, openlayersmap.getPixelFromCoordinate(ol.proj.fromLonLat([node.lon, node.lat])));
    }
    return positions.get(node);
  }
  edges.forEach((e, i) => {
    const a = pixel(e.from), b = pixel(e.to);
    const kind = e.isOptionalConnector ? 'path' :
      (!lifeMapLoaded || typeof e.traveled !== 'boolean') ? 'unknown' : e.traveled ? 'run' : 'unrun';
    if (a && b) groups[kind].push([a,b]);
    if (mode === trimmodemode && !mapPanZoomMode) {
      const d = e.distanceToPoint(mouseX, mouseY);
      if (d < nearest) { nearest = d; closestedgetomouse = i; }
    }
  });
  ctx.save();
  ctx.lineCap = ctx.lineJoin = 'round';
  function paint(segments, color, weight, dash = []) {
    if (!segments.length) return;
    ctx.setLineDash(dash);
    ctx.strokeStyle = color;
    ctx.lineWidth = weight;
    ctx.beginPath();
    for (const [a,b] of segments) {
      ctx.moveTo(a[0],a[1]);
      ctx.lineTo(b[0],b[1]);
    }
    ctx.stroke();
  }
  paint(groups.path, '#059669', 3, [6,6]);
  const roads = ['unknown','run','unrun'];
  for (const group of roads) paint(groups[group], 'rgba(255,255,255,.92)', streetInk.width + 2);
  for (const group of roads) paint(groups[group], streetInk[group], streetInk.width);
  ctx.restore();
}


function resetEdges() {
  // Ensure every node has a clean adjacency list.
  for (let i = 0; i < nodes.length; i++) {
    nodes[i].edges = [];
  }

  // Rebuild adjacency from the master edge list.
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i];

    if (
      !edge ||
      !edge.from ||
      !edge.to
    ) {
      continue;
    }

    if (!Array.isArray(edge.from.edges)) {
      edge.from.edges = [];
    }

    if (!Array.isArray(edge.to.edges)) {
      edge.to.edges = [];
    }

    edge.from.edges.push(edge);
    edge.to.edges.push(edge);

    edge.travels = 0;
  }

  // Optional paths are not required remaining roads.
  remainingedges =
    edges.filter(
      edge =>
        edge &&
        edge.distance > 0 &&
        !edge.isOptionalConnector
    ).length;

  currentnode = startnode;
}

function removeOrphans() {
  if (!startnode) {
    showMessage("Set a Start Node first!");
    return;
  }

  showMessage("Cleaning map...");
  resetEdges();

  // Reachability includes optional paths because they
  // may connect the start or separate road sections.
  floodfill(startnode);

  const newedges = [];
  const reachableNodesSet = new Set();

  totaledgedistance = 0;

  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i];

    if (edge.travels <= 0) {
      continue;
    }

    newedges.push(edge);
    reachableNodesSet.add(edge.from);
    reachableNodesSet.add(edge.to);

    // Only normal roads count toward required mileage.
    if (!edge.isOptionalConnector) {
      totaledgedistance += edge.distance;
    }
  }

  edges = newedges;
  nodes = Array.from(reachableNodesSet);

  const requiredRoadCount =
    edges.filter(
      edge => !edge.isOptionalConnector
    ).length;

  const optionalPathCount =
    edges.length - requiredRoadCount;

  totaluniqueroads = requiredRoadCount;
  totalRoadsDist = totaledgedistance;

  resetEdges();

  logDegreeHistogram(
    "after removeOrphans"
  );

  showMessage(
    `Map Cleaned: ${requiredRoadCount} road segments and ` +
    `${optionalPathCount} optional path segments.`
  );
}


function floodfill(startNode) {
    // 1. Our "To-Do List" (Stack)
    let stack = [startNode];

    while (stack.length > 0) {
        // Take the last node added to the list
        let node = stack.pop();

        for (let i = 0; i < node.edges.length; i++) {
            let edge = node.edges[i];

            // 2. If we haven't "walked" this road in the floodfill yet
            if (edge.travels === 0) {
                // Mark it as reached (using 1 is enough for the logic)
                edge.travels = 1;

                // 3. Find the node on the other side
                let nextNode = edge.OtherNodeofEdge(node);
                
                // Add the next node to the list to explore its neighbors later
                stack.push(nextNode);
            }
        }
    }
}

function prepareOptionalConnectorBase() {
  // Normal roads begin with one required traversal.
  // Optional paths begin with zero.
  for (const edge of edges) {
    edge.baseTraversals =
      edge.isOptionalConnector ? 0 : 1;

    edge.extraTraversals = 0;
  }

  const requiredRoadNodes =
    nodes.filter(node =>
      Array.isArray(node.edges) &&
      node.edges.some(
        edge =>
          edge &&
          !edge.isOptionalConnector &&
          edge.distance > 0
      )
    );

  if (requiredRoadNodes.length === 0) {
    return {
      ok: false,
      message: "No required roads were found."
    };
  }

  const requiredRoadNodeSet =
    new Set(requiredRoadNodes);

  function shortestPathFromSources(
    sources,
    isTarget
  ) {
    const distances = new Map();
    const previousEdge = new Map();
    const sourceSet = new Set(sources);
    const heap = [];

    function heapPush(item) {
      heap.push(item);

      let index = heap.length - 1;

      while (index > 0) {
        const parent =
          Math.floor((index - 1) / 2);

        if (
          heap[parent].distance <=
          heap[index].distance
        ) {
          break;
        }

        [heap[parent], heap[index]] =
          [heap[index], heap[parent]];

        index = parent;
      }
    }

    function heapPop() {
      if (heap.length === 0) return null;

      const first = heap[0];
      const last = heap.pop();

      if (heap.length > 0) {
        heap[0] = last;

        let index = 0;

        while (true) {
          const left = index * 2 + 1;
          const right = left + 1;
          let smallest = index;

          if (
            left < heap.length &&
            heap[left].distance <
              heap[smallest].distance
          ) {
            smallest = left;
          }

          if (
            right < heap.length &&
            heap[right].distance <
              heap[smallest].distance
          ) {
            smallest = right;
          }

          if (smallest === index) break;

          [heap[index], heap[smallest]] =
            [heap[smallest], heap[index]];

          index = smallest;
        }
      }

      return first;
    }

    for (const source of sources) {
      distances.set(source, 0);

      heapPush({
        node: source,
        distance: 0
      });
    }

    while (heap.length > 0) {
      const item = heapPop();
      const node = item.node;

      if (
        item.distance !==
        distances.get(node)
      ) {
        continue;
      }

      if (isTarget(node)) {
        const path = [];
        let current = node;

        while (!sourceSet.has(current)) {
          const edge =
            previousEdge.get(current);

          if (!edge) return null;

          path.push(edge);
          current =
            edge.OtherNodeofEdge(current);
        }

        path.reverse();

        return {
          target: node,
          path: path,
          distance: item.distance
        };
      }

      if (!Array.isArray(node.edges)) {
        continue;
      }

      for (const edge of node.edges) {
        if (!edge || edge.distance <= 0) {
          continue;
        }

        const next =
          edge.OtherNodeofEdge(node);

        if (!next) continue;

        const nextDistance =
          item.distance + edge.distance;

        if (
          nextDistance <
          (distances.get(next) ?? Infinity)
        ) {
          distances.set(
            next,
            nextDistance
          );

          previousEdge.set(next, edge);

          heapPush({
            node: next,
            distance: nextDistance
          });
        }
      }
    }

    return null;
  }

  function getBaseReachableNodes() {
    const reached = new Set();
    const stack = [startnode];

    reached.add(startnode);

    while (stack.length > 0) {
      const node = stack.pop();

      if (!Array.isArray(node.edges)) {
        continue;
      }

      for (const edge of node.edges) {
        if (
          !edge ||
          edge.distance <= 0 ||
          (edge.baseTraversals || 0) <= 0
        ) {
          continue;
        }

        const next =
          edge.OtherNodeofEdge(node);

        if (
          next &&
          !reached.has(next)
        ) {
          reached.add(next);
          stack.push(next);
        }
      }
    }

    return reached;
  }

  let activatedPathSegments = 0;

  // If the start is on a path-only node, activate the
  // shortest path to a required road in both directions.
  if (!requiredRoadNodeSet.has(startnode)) {
    const access =
      shortestPathFromSources(
        [startnode],
        node =>
          requiredRoadNodeSet.has(node)
      );

    if (!access) {
      return {
        ok: false,
        message:
          "The selected start cannot reach a required road."
      };
    }

    for (const edge of access.path) {
      if (edge.isOptionalConnector) {
        if (
          (edge.baseTraversals || 0) < 2
        ) {
          activatedPathSegments++;
        }

        edge.baseTraversals =
          Math.max(
            edge.baseTraversals || 0,
            2
          );
      }
    }
  }

  // Connect any required-road sections that can only
  // reach each other through optional paths.
  while (true) {
    const reached =
      getBaseReachableNodes();

    const allRequiredRoadsReached =
      requiredRoadNodes.every(
        node => reached.has(node)
      );

    if (allRequiredRoadsReached) {
      break;
    }

    const bridge =
      shortestPathFromSources(
        Array.from(reached),
        node =>
          requiredRoadNodeSet.has(node) &&
          !reached.has(node)
      );

    if (!bridge) {
      return {
        ok: false,
        message:
          "Some required roads cannot be reached."
      };
    }

    let newlyActivated = 0;

    for (const edge of bridge.path) {
      if (
        edge.isOptionalConnector &&
        (edge.baseTraversals || 0) < 1
      ) {
        edge.baseTraversals = 1;
        newlyActivated++;
        activatedPathSegments++;
      }
    }

    if (newlyActivated === 0) {
      return {
        ok: false,
        message:
          "Could not connect all required roads."
      };
    }
  }

  return {
    ok: true,
    activatedPathSegments:
      activatedPathSegments
  };
}

function solveRES() {
  if (!startnode) {
    showMessage("Error: No start node selected.");
    return;
  }

  const routeProfile = getActiveRouteProfile();
  lastRouteProfileName = routeProfile.label;

  showMessage(`Building ${routeProfile.label} route (closed Euler tour)...`);
  navMode = false;
  solverRunning = false;

// Clean graph and rebuild adjacency.
removeOrphans();
resetEdges();

// Decide which optional paths are needed for start access
// or to connect otherwise separated required-road sections.
const optionalPreparation =
  prepareOptionalConnectorBase();

if (!optionalPreparation.ok) {
  console.error(
    "Optional path preparation failed:",
    optionalPreparation.message
  );

  showMessage(
    optionalPreparation.message
  );

  return;
}

console.log(
  "Optional path segments activated:",
  optionalPreparation.activatedPathSegments
);

  // -----------------------------
  // 1) Odd-degree nodes
  // -----------------------------
  const oddNodes = [];
  let deadEnds = 0;

const activeBaseNodes = new Set();
let activeBaseTraversalCount = 0;

for (let i = 0; i < nodes.length; i++) {
  const node = nodes[i];

  const degree =
    Array.isArray(node.edges)
      ? node.edges.reduce(
          (sum, edge) =>
            sum +
            (edge.baseTraversals || 0),
          0
        )
      : 0;

  if (degree > 0) {
    activeBaseNodes.add(node);
  }

  if (degree === 1) {
    deadEnds++;
  }

  if (degree % 2 !== 0) {
    oddNodes.push(node);
  }
}

for (const edge of edges) {
  const baseCount =
    edge.baseTraversals || 0;

  if (baseCount > 0) {
    activeBaseTraversalCount += baseCount;
    activeBaseNodes.add(edge.from);
    activeBaseNodes.add(edge.to);
  }
}

// Graph tree-ishness signal using only activated edges.
const cycleSignal =
  activeBaseTraversalCount -
  activeBaseNodes.size +
  1;

  // Reset multiplicity counters (NOT boolean)
  for (let e of edges) e.extraTraversals = 0;

  const nOdd = oddNodes.length;

  // If already Eulerian, skip pairing entirely
  if (nOdd === 0) {
    console.log("Graph already Eulerian (0 odd nodes). Skipping pairing/doubling.");
  }

  // -----------------------------
  // 2) All-pairs distances between odd nodes (Dijkstra from each odd node)
  // -----------------------------
  const matrix = Array.from({ length: nOdd }, () => Array(nOdd).fill(0));
  const distMaps = [];

  for (let i = 0; i < nOdd; i++) {
    const res = dijkstra(oddNodes[i]);
    distMaps[i] = res && res.distances ? res.distances : new Map();
  }

  let unreachablePairs = 0;
  for (let i = 0; i < nOdd; i++) {
    for (let j = 0; j < nOdd; j++) {
      if (i === j) {
        matrix[i][j] = 0;
      } else {
        const d = distMaps[i].get(oddNodes[j]);
        if (d === undefined) {
          matrix[i][j] = 1e15;
          unreachablePairs++;
        } else {
          matrix[i][j] = d;
        }
      }
    }
  }

  if (unreachablePairs > 0) {
    console.warn(
      "Warning: some odd-node pairs are unreachable. " +
        "This usually means the remaining graph is disconnected. " +
        "Try removeOrphans() again or trim less aggressively."
    );
  }

  // -----------------------------
  // 3) Pairing heuristic (UPGRADED)
  //    - baseline deterministic "nearest-first"
  //    - multi-start random greedy + local swaps
  //    - PLUS: short “ILS” pass with stronger rewires
  // -----------------------------
  function totalCostIdx(pairsIdx) {
    let sum = 0;
    for (let k = 0; k < pairsIdx.length; k++) sum += matrix[pairsIdx[k][0]][pairsIdx[k][1]];
    return sum;
  }

  function greedyPairingFromOrder(orderIdx) {
    const unmatched = new Set(orderIdx);
    const pairsIdx = [];

    while (unmatched.size > 1) {
      let i = null;
      for (const v of orderIdx) {
        if (unmatched.has(v)) {
          i = v;
          break;
        }
      }
      if (i === null) break;
      unmatched.delete(i);

      let bestJ = -1;
      let bestCost = Infinity;

      for (const j of unmatched) {
        const c = matrix[i][j];
        if (c < bestCost) {
          bestCost = c;
          bestJ = j;
        }
      }

      if (bestJ !== -1 && bestCost < 1e14) {
        pairsIdx.push([i, bestJ]);
        unmatched.delete(bestJ);
      } else {
        break;
      }
    }
    return pairsIdx;
  }

  function localSwapImprove(pairsIdx) {
    let improved = true;
    let passes = 0;
    const MAX_PASSES = 200;

    while (improved && passes < MAX_PASSES) {
      improved = false;
      passes++;

      for (let p = 0; p < pairsIdx.length; p++) {
        for (let q = p + 1; q < pairsIdx.length; q++) {
          const a = pairsIdx[p][0],
            b = pairsIdx[p][1];
          const c = pairsIdx[q][0],
            d = pairsIdx[q][1];

          const current = matrix[a][b] + matrix[c][d];
          const swap1 = matrix[a][c] + matrix[b][d];
          const swap2 = matrix[a][d] + matrix[b][c];

          if (swap1 + 1e-9 < current || swap2 + 1e-9 < current) {
            if (swap1 <= swap2) {
              pairsIdx[p] = [a, c];
              pairsIdx[q] = [b, d];
            } else {
              pairsIdx[p] = [a, d];
              pairsIdx[q] = [b, c];
            }
            improved = true;
          }
        }
      }
    }
    return { pairsIdx, passes };
  }

  function shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  // --- NEW: stronger improvement pass (time-bounded) ---
  // Works on your bestPairsIdx and tries “4-node rewires” + some random perturbations,
  // then re-runs local swaps to settle.
  function improvePairingILS(pairsIdx, timeBudgetMs = 140) {
    if (!pairsIdx || pairsIdx.length < 2) return { pairsIdx, passes: 0, moves: 0 };

    const tEnd = performance.now() + timeBudgetMs;

    // Helper to pick 2 distinct pair indices
    function pickTwoPairs(n) {
      const p = Math.floor(Math.random() * n);
      let q = Math.floor(Math.random() * n);
      if (q === p) q = (q + 1) % n;
      return [p, q];
    }

    // 4-node rewire candidates:
    // pairs: (a-b) and (c-d)
    // options:
    //   (a-c, b-d)  or (a-d, b-c)  (same as local swap)
    // plus “rotate endpoints” by swapping just one endpoint in a different direction
    // (this is basically the same space, but we apply it stochastically + allow worsening moves sometimes).
    let best = pairsIdx.map(x => [x[0], x[1]]);
    let bestCost = totalCostIdx(best);

    let moves = 0;
    let settlePasses = 0;

    // Small “temperature” for occasional uphill moves (helps escape local minima)
    let T = Math.max(1, bestCost * 0.001);

    while (performance.now() < tEnd) {
      moves++;

      // Clone current
      let cur = best.map(x => [x[0], x[1]]);
      let curCost = bestCost;

      // Randomly perturb a few times, then settle with localSwapImprove
      const perturbSteps = 2 + Math.floor(Math.random() * 4);
      for (let s = 0; s < perturbSteps; s++) {
        const [pi, qi] = pickTwoPairs(cur.length);
        const a = cur[pi][0], b = cur[pi][1];
        const c = cur[qi][0], d = cur[qi][1];

        const current = matrix[a][b] + matrix[c][d];
        const opt1 = matrix[a][c] + matrix[b][d];
        const opt2 = matrix[a][d] + matrix[b][c];

        // Choose best of 3 (stay, opt1, opt2) but allow occasional uphill
        let chosen = 0; // 0=stay, 1=opt1, 2=opt2
        let bestLocal = current;

        if (opt1 < bestLocal) { bestLocal = opt1; chosen = 1; }
        if (opt2 < bestLocal) { bestLocal = opt2; chosen = 2; }

        // Metropolis accept (tiny chance to accept worse)
        if (chosen === 0) {
          const worseCandidate = (Math.random() < 0.5) ? 1 : 2;
          const candCost = worseCandidate === 1 ? opt1 : opt2;
          const delta = candCost - current;
          if (delta > 0 && Math.random() < Math.exp(-delta / T)) {
            chosen = worseCandidate;
          }
        }

        if (chosen === 1) {
          cur[pi] = [a, c];
          cur[qi] = [b, d];
          curCost += (opt1 - current);
        } else if (chosen === 2) {
          cur[pi] = [a, d];
          cur[qi] = [b, c];
          curCost += (opt2 - current);
        }
      }

      // Settle with deterministic swap improvement
      const improved = localSwapImprove(cur);
      cur = improved.pairsIdx;
      settlePasses += improved.passes;

      const newCost = totalCostIdx(cur);

      if (newCost + 1e-9 < bestCost) {
        best = cur.map(x => [x[0], x[1]]);
        bestCost = newCost;
        // cool a bit (we’re improving)
        T = Math.max(1, T * 0.85);
      } else {
        // gently heat (no improvement)
        T = T * 1.05;
      }
    }

    return { pairsIdx: best, passes: settlePasses, moves };
  }

  // Build a deterministic "nearest-first" order baseline
  const baseOrder = [];
  for (let i = 0; i < nOdd; i++) baseOrder.push(i);

  let nearestFirst = baseOrder.slice();
  if (nOdd > 2) {
    // Start from the odd node with the smallest nearest-neighbor distance
    let bestStart = 0;
    let bestNN = Infinity;
    for (let i = 0; i < nOdd; i++) {
      let nn = Infinity;
      for (let j = 0; j < nOdd; j++) if (i !== j) nn = Math.min(nn, matrix[i][j]);
      if (nn < bestNN) {
        bestNN = nn;
        bestStart = i;
      }
    }

    // Greedy build an order by repeatedly going to nearest unvisited
    const visited = new Set([bestStart]);
    nearestFirst = [bestStart];
    while (nearestFirst.length < nOdd) {
      const last = nearestFirst[nearestFirst.length - 1];
      let bestNext = -1;
      let bestD = Infinity;
      for (let j = 0; j < nOdd; j++) {
        if (visited.has(j)) continue;
        const d = matrix[last][j];
        if (d < bestD) {
          bestD = d;
          bestNext = j;
        }
      }
      if (bestNext === -1) break;
      visited.add(bestNext);
      nearestFirst.push(bestNext);
    }
  }

  // TRIES scales with problem size (more odds => more attempts)
  // (caps to keep runtime reasonable in-browser)
  const TRIES = Math.min(3000, Math.max(400, nOdd * 120));

  let bestPairsIdx = [];
  let bestCost = Infinity;
  let bestPasses = 0;

  // Seed with deterministic baseline first (often already very good)
  if (nOdd > 0) {
    let seedPairs = greedyPairingFromOrder(nearestFirst);
    const improvedSeed = localSwapImprove(seedPairs);
    seedPairs = improvedSeed.pairsIdx;
    bestPairsIdx = seedPairs.slice();
    bestCost = totalCostIdx(bestPairsIdx);
    bestPasses = improvedSeed.passes;
  }

  // Multi-start randomized search
  for (let t = 0; t < TRIES; t++) {
    const order = shuffle(baseOrder.slice());
    let pairsIdx = greedyPairingFromOrder(order);

    const improved = localSwapImprove(pairsIdx);
    pairsIdx = improved.pairsIdx;

    const cost = totalCostIdx(pairsIdx);
    if (cost < bestCost) {
      bestCost = cost;
      bestPairsIdx = pairsIdx.slice();
      bestPasses = improved.passes;
    }
  }
  
  // NEW: multi-start ILS (stronger, still browser-safe)
let ilsMoves = 0;
let ilsPasses = 0;

if (nOdd > 0) {
  let bestILS = bestPairsIdx.slice();
  let bestILSCost = totalCostIdx(bestILS);

  const ILS_RUNS = 8;   // number of restarts
  const ILS_MS   = 80;  // ms per restart (~640ms total)

  for (let r = 0; r < ILS_RUNS; r++) {
    // Shuffle pair order to change basin
    const seed = bestPairsIdx.slice();
    for (let i = seed.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [seed[i], seed[j]] = [seed[j], seed[i]];
    }

    const ils = improvePairingILS(seed, ILS_MS);
    ilsMoves += ils.moves || 0;
    ilsPasses += ils.passes || 0;

    const c = totalCostIdx(ils.pairsIdx);
    if (c + 1e-9 < bestILSCost) {
      bestILSCost = c;
      bestILS = ils.pairsIdx.slice();
    }
  }

  bestPairsIdx = bestILS;
  bestCost = bestILSCost;
}


  const pairs = bestPairsIdx.map(([i, j]) => [oddNodes[i], oddNodes[j]]);
  console.log(
    `Pairing complete: odd=${nOdd} pairs=${pairs.length} tries=${TRIES} ` +
      `swapPasses=${bestPasses} ilsMoves=${ilsMoves} ilsPasses=${ilsPasses} pairCost=${bestCost.toFixed(2)}`
  );

  // -----------------------------
  // 4) Apply doublings via shortest paths
  // -----------------------------
  for (const [a, b] of pairs) {
    const pathEdges = getPathEdges(a, b);
    for (const e of pathEdges) {
      if (!e) continue;
      e.extraTraversals = (e.extraTraversals || 0) + 1;
    }
  }

  // -----------------------------
  // 5) Hierholzer on multigraph (your turn-aware + pocket-clearing version)
  // -----------------------------
  const usedCount = new Map();

function requiredTraversals(edge) {
  if (!edge || edge.distance <= 0) {
    return 0;
  }

  return (
    (edge.baseTraversals || 0) +
    (edge.extraTraversals || 0)
  );
}

  function safeOtherNode(edge, node) {
    if (!edge || !node) return null;
    if (edge.from === node) return edge.to;
    if (edge.to === node) return edge.from;
    return null;
  }

  function bearingDeg(a, b) {
    const lat1 = (a.lat * Math.PI) / 180;
    const lat2 = (b.lat * Math.PI) / 180;
    const dLon = ((b.lon - a.lon) * Math.PI) / 180;

    const y = Math.sin(dLon) * Math.cos(lat2);
    const x =
      Math.cos(lat1) * Math.sin(lat2) -
      Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);

    let brng = (Math.atan2(y, x) * 180) / Math.PI;
    brng = (brng + 360) % 360;
    return brng;
  }

  function turnAngleDeg(prevBear, nextBear) {
    let d = Math.abs(nextBear - prevBear);
    if (d > 180) d = 360 - d;
    return d;
  }

  function totalRemainingTraversals() {
    let total = 0;
    for (let i = 0; i < edges.length; i++) {
      const e = edges[i];
      const req = requiredTraversals(e);
      const used = usedCount.get(e) || 0;
      if (used < req) total += req - used;
    }
    return total;
  }

  function pocketSizeTraversals(startNode, blockedEdge) {
    if (!startNode) return 0;

    const visitedNodes = new Set();
    const visitedEdges = new Set();
    const stack = [startNode];
    visitedNodes.add(startNode);

    let count = 0;

    while (stack.length > 0) {
      const u = stack.pop();
      if (!u.edges) continue;

      for (let i = 0; i < u.edges.length; i++) {
        const e = u.edges[i];
        if (!e) continue;
        if (e === blockedEdge) continue;

        const req = requiredTraversals(e);
        const used = usedCount.get(e) || 0;
        if (used >= req) continue;

        if (!visitedEdges.has(e)) {
          visitedEdges.add(e);
          count += req - used;
        }

        const v = safeOtherNode(e, u);
        if (v && !visitedNodes.has(v)) {
          visitedNodes.add(v);
          stack.push(v);
        }
      }
    }
    return count;
  }

  function getBestNextEdge(node, prevNode, prevEdge, globalRemaining) {
    if (!node || !node.edges || node.edges.length === 0) return null;

    const hasIncoming = !!(prevNode && prevNode !== node);
    const incomingBearing = hasIncoming ? bearingDeg(prevNode, node) : null;

    let best = null;
    let bestScore = Infinity;

    const pocketThresh = Math.max(
      routeProfile.minPocket ?? 6,
      Math.floor(globalRemaining * (routeProfile.pocketFraction ?? 0.06))
    );

    for (let k = 0; k < node.edges.length; k++) {
      const e = node.edges[k];
      const req = requiredTraversals(e);
      if (req <= 0) continue;

      const used = usedCount.get(e) || 0;
      if (used >= req) continue;

      const other = safeOtherNode(e, node);
      if (!other) continue;

      let score = 0;

      if (hasIncoming) {
        const outBearing = bearingDeg(node, other);
        const ang = turnAngleDeg(incomingBearing, outBearing);

        // Prefer straighter, more natural choices. Watch-friendly makes this stronger.
        score += ang * (routeProfile.turnWeight ?? 1);

        // Strong extra penalty for U-turn-like choices when alternatives are legal.
        if (ang > 150) score += routeProfile.uTurnPenalty ?? 200;
      }

      const pocket = pocketSizeTraversals(other, e);
      if (pocket > 0 && pocket <= pocketThresh) {
        // Prefer clearing small dead-end/pocket areas immediately.
        // Shortest profile sets this near zero; Watch-friendly makes it stronger.
        const pocketBonus = routeProfile.pocketBonus ?? 220;
        const pocketScale = routeProfile.pocketScale ?? 20;
        const pocketMaxReduction = routeProfile.pocketMaxReduction ?? 200;
        score -= Math.max(0, pocketBonus - Math.min(pocketMaxReduction, pocket * pocketScale));
      }

      if (prevEdge && e.wayid && prevEdge.wayid && e.wayid === prevEdge.wayid) {
        score -= routeProfile.sameWayBonus ?? 15;
      }

      const remaining = req - used;
      score -= Math.min(routeProfile.repeatedTraversalBonus ?? 5, remaining);

      if (score < bestScore) {
        bestScore = score;
        best = e;
      }
    }

    return best;
  }

  resetEdges();

  const nodeStack = [startnode];
  const edgeStack = [];
  const circuitEdges = [];

  const prevNodeStack = [null];
  const prevEdgeStack = [null];

  while (nodeStack.length > 0) {
    const v = nodeStack[nodeStack.length - 1];
    const prevV = prevNodeStack[prevNodeStack.length - 1];
    const prevE = prevEdgeStack[prevEdgeStack.length - 1];

    const globalRem = totalRemainingTraversals();
    const e = getBestNextEdge(v, prevV, prevE, globalRem);

    if (e) {
      usedCount.set(e, (usedCount.get(e) || 0) + 1);

      const w = safeOtherNode(e, v);
      if (!w) {
        console.warn("Discontinuity during Euler build: edge not incident to current node", e, v);
        break;
      }

      nodeStack.push(w);
      edgeStack.push(e);

      prevNodeStack.push(v);
      prevEdgeStack.push(e);
    } else {
      nodeStack.pop();
      prevNodeStack.pop();
      prevEdgeStack.pop();

      if (edgeStack.length > 0) {
        circuitEdges.push(edgeStack.pop());
      }
    }
  }

  circuitEdges.reverse();

  // -----------------------------
  // 6) Convert to Route (as you do now)
  // -----------------------------
  mode = solveRESmode;

  bestdistance = Infinity;
  bestroute = null;

  currentroute = new Route(startnode, null);

  let curr = startnode;
  for (let i = 0; i < circuitEdges.length; i++) {
    const e = circuitEdges[i];
    const next = safeOtherNode(e, curr);
    if (!next) {
      console.warn("Discontinuity during route conversion: edge not incident to curr", e, curr);
      break;
    }
    currentroute.addWaypoint(next, e.distance, 0);
    curr = next;
  }

  bestdistance = currentroute.distance;
  bestroute = currentroute.copy ? currentroute.copy() : currentroute;
  remainingedges = 0;

  const endedAtStart = curr === startnode;
  showMessage(
    endedAtStart
      ? `${routeProfile.label} route built. Click STOP SOLVER for summary/export.`
      : "Route built but not closed (unexpected)."
  );

  redraw();
  openlayersmap.render();

  // -----------------------------
  // 7) Stats + “is this unavoidable?” diagnostics
  // -----------------------------
  let baseRouteDistance = 0;
let addedDistance = 0;
let addedTraversals = 0;

for (const edge of edges) {
  const base =
    edge.baseTraversals || 0;

  const extra =
    edge.extraTraversals || 0;

  baseRouteDistance +=
    base * edge.distance;

  if (extra > 0) {
    addedTraversals += extra;
    addedDistance +=
      extra * edge.distance;
  }
}

const expectedFinal =
  baseRouteDistance + addedDistance;
  const eff = bestdistance && bestdistance > 0 ? (totalRoadsDist / bestdistance) * 100 : 0;

  console.log(
    `Euler route built (${routeProfile.label}): ${(bestdistance / 1000).toFixed(2)} km | ` +
      `Efficiency: ${eff.toFixed(1)}% | ` +
      `Added distance: ${(addedDistance / 1000).toFixed(2)} km | ` +
      `Extra traversals: ${addedTraversals} | ` +
      `Expected final: ${(expectedFinal / 1000).toFixed(2)} km | ` +
      `Closed: ${endedAtStart}`
  );

  console.log(
    `Graph diagnostics: odd=${nOdd} deadEnds=${deadEnds} cycleSignal(E-N+1)=${cycleSignal} ` +
      `(low cycleSignal + many deadEnds => repeats are mathematically unavoidable)`
  );

  const diff = Math.abs(bestdistance - expectedFinal);
  if (diff > 5) {
    console.warn("Sanity check: bestdistance differs from expectedFinal by", diff.toFixed(2), "meters");
  }
}

function loadNearbyConnectorPaths() {
  if (!connectorStartNode || !connectorEndNode) {
    showMessage("Choose both connector nodes first.");
    return;
  }

  // Add roughly 100 meters of padding around the two selected nodes
  const latPad = 0.001;
  const averageLat =
    (connectorStartNode.lat + connectorEndNode.lat) / 2;

  const lonPad =
    0.001 / Math.max(
      0.2,
      Math.cos(averageLat * Math.PI / 180)
    );

  const south =
    Math.min(connectorStartNode.lat, connectorEndNode.lat) - latPad;

  const north =
    Math.max(connectorStartNode.lat, connectorEndNode.lat) + latPad;

  const west =
    Math.min(connectorStartNode.lon, connectorEndNode.lon) - lonPad;

  const east =
    Math.max(connectorStartNode.lon, connectorEndNode.lon) + lonPad;

  const query = `
[out:xml][timeout:60];
(
  way(${south},${west},${north},${east})
    ["highway"~"^(path|footway|pedestrian|track|steps|cycleway)$"]
    ["access"!~"^(no|private)$"]
    ["foot"!~"no"];
);
(._;>;);
out;
`;

  showMessage("Looking for nearby OSM paths...");

  runOverpassQuery(
    query,

    function(responseText) {
      const parser = new DOMParser();
      const xml = parser.parseFromString(
        responseText,
        "text/xml"
      );

      const pathWays = xml.getElementsByTagName("way");
      const pathNodes = xml.getElementsByTagName("node");

      // Save the result so the next step can use it
      window.connectorOSMxml = xml;
connectorPreviewSegments = [];
      console.log(
        "Connector OSM results:",
        pathWays.length,
        "ways and",
        pathNodes.length,
        "nodes"
      );

      if (pathWays.length === 0) {
        showMessage("No nearby OSM paths found.");
        return;
      }

      showMessage(
        `Found ${pathWays.length} nearby path way(s).`
      );
    },

    function(error) {
      console.error("Connector path search failed:", error);
      showMessage("Could not load nearby OSM paths.");
    }
  );
}

function handleConnectorNodeClick() {
  const PICK_RADIUS_PX = 18;
  const PICK_RADIUS_SQUARED =
    PICK_RADIUS_PX * PICK_RADIUS_PX;

  let closestNode = null;
  let closestDistanceSquared =
    PICK_RADIUS_SQUARED;

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];

    const coordinate = ol.proj.fromLonLat([
      node.lon,
      node.lat
    ]);

    const pixel =
      openlayersmap.getPixelFromCoordinate(coordinate);

    if (!pixel) continue;

    const dx = pixel[0] - mouseX;
    const dy = pixel[1] - mouseY;
    const distanceSquared = dx * dx + dy * dy;

    if (distanceSquared < closestDistanceSquared) {
      closestDistanceSquared = distanceSquared;
      closestNode = node;
    }
  }

  if (!closestNode) {
    showMessage("Click closer to a node.");
    return;
  }

  // First click: connector beginning
  if (!connectorStartNode) {
    connectorStartNode = closestNode;
    connectorEndNode = null;

    showMessage(
      "First node selected. Now click the ending node."
    );

    redraw();
    openlayersmap.render();
    return;
  }

  if (closestNode === connectorStartNode) {
    showMessage("Choose a different ending node.");
    return;
  }

  // Second click: connector ending
  connectorEndNode = closestNode;

  showMessage(
    "Connector endpoints selected."
  );

  console.log(
    "Manual connector start:",
    connectorStartNode
  );

  console.log(
    "Manual connector end:",
    connectorEndNode
  );

  redraw();
  openlayersmap.render();
}



function mousePressed() {
// 0) If the Route Summary modal is up, handle its two buttons only
if (mode === downloadGPXmode) {
  let boxH = 450;
  let y = height / 2 - boxH / 2;

  let btnW = 145;
  let btnH = 50;
  let gap = 20;
  let leftBtnX = width / 2 - btnW - gap / 2;
  let rightBtnX = width / 2 + gap / 2;
  let btnY = y + 350;

  let clickedBack =
    mouseX > leftBtnX &&
    mouseX < leftBtnX + btnW &&
    mouseY > btnY &&
    mouseY < btnY + btnH;

  let clickedDownload =
    mouseX > rightBtnX &&
    mouseX < rightBtnX + btnW &&
    mouseY > btnY &&
    mouseY < btnY + btnH;

  if (clickedBack) {
    returnToEditMode();
    return;
  }

  if (clickedDownload) {
    if (typeof downloadGPX === "function") {
      downloadGPX();
      showMessage("Downloading GPX...");
    } else {
      console.error("downloadGPX() not found.");
      showMessage("Download failed: missing downloadGPX()");
    }
    return;
  }

  return; // keep modal open
}

  // 0.5) TOP TOOLBAR CLICK: UNDO TRIM (must be handled here because draw() is not looping)
  // These values MUST match drawToolbar()
  const toolBtnW = 170;
  const toolBtnH = 40;
  const toolMargin = 10;
  const toolY = 10;

  // Undo button exists only while trimming
  if (mode === trimmodemode) {
   const undoX = width - (toolBtnW + toolMargin); // matches new drawToolbar()
    const undoY = toolY;

    if (mouseX > undoX && mouseX < undoX + toolBtnW && mouseY > undoY && mouseY < undoY + toolBtnH) {
      if (typeof undoTrim === "function") {
        undoTrim();
        showMessage("Undo trim");
      } else {
        console.error("undoTrim() not found.");
        showMessage("Undo failed: missing undoTrim()");
      }

      // force refresh (because noLoop())
      redraw();
      openlayersmap.render();
      return;
    }
  }


	if (mode === connectorMode) return handleConnectorNodeClick();

  // 2) START/STOP BUTTON (Bottom Left)
  let btnW = 140;
  let btnH = 40;
  let btnX = 20;
  let btnY = height - 60;

  if (mouseX > btnX && mouseX < btnX + btnW && mouseY > btnY && mouseY < btnY + btnH) {
    if (!startnode) {
      showMessage("Click a node to set Start first!");
      return;
    }

    const routeReady =
      (bestroute && bestroute.waypoints && bestroute.waypoints.length > 0) ||
      (bestdistance !== Infinity && bestdistance > 0);

    if (navMode === true || routeReady) {
      navMode = false;
      solverRunning = false;

      noLoop();
      mode = downloadGPXmode;
      showMessage("Route Summary (export when ready).");

      redraw();
      openlayersmap.render();
      return;
    }

    mode = solveRESmode;
    solverRunning = false;

solveRES();

    noLoop();
    navMode = true;

    showMessage("Route built. Click STOP SOLVER for summary/export.");

    redraw();
    openlayersmap.render();
    return;
  }

  // 2.5) ROUTE STYLE BUTTON (before solving)
  if (startnode) {
    const routeReady =
      (bestroute && bestroute.waypoints && bestroute.waypoints.length > 0) ||
      (bestdistance !== Infinity && bestdistance > 0);

    const b = routeStyleButtonBounds();
    if (!routeReady && !navMode &&
        mouseX > b.x && mouseX < b.x + b.w &&
        mouseY > b.y && mouseY < b.y + b.h) {
      cycleRouteProfile();
      return;
    }
  }

  // 3) If we're in PAN/ZOOM mode, ignore canvas editing clicks
  if (mapPanZoomMode) return;

  // 4) NODE PICKING
  if (mode === selectnodemode) {
    const R = 18;
    const R2 = R * R;

    let best = null;
    let bestD2 = R2;

    for (let i = 0; i < nodes.length; i++) {
      let n = nodes[i];
      let coord = ol.proj.fromLonLat([n.lon, n.lat]);
      let pix = openlayersmap.getPixelFromCoordinate(coord);
      if (!pix) continue;

      if (pix[0] < -20 || pix[0] > width + 20 || pix[1] < -20 || pix[1] > height + 20) continue;

      let dx = pix[0] - mouseX;
      let dy = pix[1] - mouseY;
      let d2 = dx * dx + dy * dy;

      if (d2 < bestD2) {
        bestD2 = d2;
        best = n;
      }
    }

    if (best) {
  startnode = best;
  currentnode = startnode;

const startTouchesRequiredRoad =
  Array.isArray(startnode.edges) &&
  startnode.edges.some(
    edge =>
      edge &&
      !edge.isOptionalConnector
  );

// Normal road starts can use the usual immediate cleanup.
// Path-only starts must keep the road graph intact until
// the solver activates the access path.
if (startTouchesRequiredRoad) {
  removeOrphans();
} else {
  console.log(
    "Path-only start selected. Delaying orphan cleanup."
  );
}

precomputeDistToStart();


      if (typeof Route === "function") {
        currentroute = new Route(startnode, null);
      }

      bestroute = null;
      bestdistance = Infinity;
      navMode = false;
      solverRunning = false;

      showMessage("Start Locked! Toggle PAN/ZOOM to move, or TRIM/EDIT to trim roads.");
      setMode(trimmodemode);

      redraw();
      openlayersmap.render();
    } else {
      showMessage("No node close enough—zoom in and click nearer a node.");
    }
    return;
  }

  // 5) TRIMMING (PIXEL-SPACE PICK)
  if (mode === trimmodemode) {
    function pointSegDist2(px, py, ax, ay, bx, by) {
      const abx = bx - ax, aby = by - ay;
      const apx = px - ax, apy = py - ay;
      const abLen2 = abx * abx + aby * aby;
      if (abLen2 === 0) {
        const dx = px - ax, dy = py - ay;
        return dx * dx + dy * dy;
      }
      let t = (apx * abx + apy * aby) / abLen2;
      t = Math.max(0, Math.min(1, t));
      const cx = ax + t * abx;
      const cy = ay + t * aby;
      const dx = px - cx, dy = py - cy;
      return dx * dx + dy * dy;
    }

    const PICK_PX = 22;
    const PICK_PX2 = PICK_PX * PICK_PX;

    let bestIdx = -1;
    let bestD2 = Infinity;

    for (let i = 0; i < edges.length; i++) {
      const e = edges[i];
      if (!e || !e.from || !e.to) continue;

      const aCoord = ol.proj.fromLonLat([e.from.lon, e.from.lat]);
      const bCoord = ol.proj.fromLonLat([e.to.lon, e.to.lat]);
      const aPix = openlayersmap.getPixelFromCoordinate(aCoord);
      const bPix = openlayersmap.getPixelFromCoordinate(bCoord);
      if (!aPix || !bPix) continue;

      const pad = 30;
      const minX = Math.min(aPix[0], bPix[0]) - pad;
      const maxX = Math.max(aPix[0], bPix[0]) + pad;
      const minY = Math.min(aPix[1], bPix[1]) - pad;
      const maxY = Math.max(aPix[1], bPix[1]) + pad;
      if (mouseX < minX || mouseX > maxX || mouseY < minY || mouseY > maxY) continue;

      const d2 = pointSegDist2(mouseX, mouseY, aPix[0], aPix[1], bPix[0], bPix[1]);
      if (d2 < bestD2) {
        bestD2 = d2;
        bestIdx = i;
      }
    }

    if (bestIdx !== -1 && bestD2 <= PICK_PX2) {
      closestedgetomouse = bestIdx;
      handleTrimming();
    } else {
      showMessage("Click closer to the road line (or zoom in a bit).");
    }

    return;
  }
}

// Reset the "glass wall" when mouse is released so the map stays zoomable in choosemapmode
function mouseReleased() {
    if (mode == choosemapmode) {
        canvas.elt.style.pointerEvents = 'none';
    }
}

function calcdistance(lat1, long1, lat2, long2) {
	lat1 = radians(lat1);
	long1 = radians(long1);
	lat2 = radians(lat2);
	long2 = radians(long2);
	return 2 * asin(sqrt(pow(sin((lat2 - lat1) / 2), 2) + cos(lat1) * cos(lat2) * pow(sin((long2 - long1) / 2), 2))) * 6371.0;
}

// Single reusable toast (no stacked boxes)
let msgToast = null;
let msgToastTimer = null;

function showMessage(msg, stayVisible = false) {
  // Create once
  if (!msgToast) {
    msgToast = createDiv('');
    msgToast.id('statusMsg');
    msgToast.style('position', 'fixed');
    msgToast.style('top', (HEADER_H + 12) + 'px');   // just below the header
    msgToast.style('left', '50%');
    msgToast.style('transform', 'translateX(-50%)');
    msgToast.style('padding', '8px 14px');
    msgToast.style('border-radius', '10px');
    msgToast.style('background', 'rgba(0,0,0,0.70)');
    msgToast.style('color', 'white');
    msgToast.style('font-family', '"Lucida Sans Unicode", "Lucida Grande", sans-serif');
    msgToast.style('font-size', '14px');
    msgToast.style('line-height', '1.2');
    msgToast.style('text-align', 'center');
    msgToast.style('z-index', '10002');
    msgToast.style('max-width', '70vw');
    msgToast.style('pointer-events', 'none'); // never blocks map clicks
  }

  msgToast.html(msg);
  msgToast.show();

 // Cancel any previous timer.
if (msgToastTimer) {
  clearTimeout(msgToastTimer);
  msgToastTimer = null;
}

// Normal messages disappear; drawing instructions remain visible.
if (!stayVisible) {
  msgToastTimer = setTimeout(() => {
    hideMessage();
  }, 2500);
}
}

function hideMessage() {
  if (msgToast) msgToast.hide();
  if (msgToastTimer) {
    clearTimeout(msgToastTimer);
    msgToastTimer = null;
  }
}

function returnToEditMode() {
  // Remove solver-only traversal markings.
  for (const edge of edges) {
    if (!edge) continue;
    edge.extraTraversals = 0;
    edge.travels = 0;
  }

  // Clear the completed route without clearing the edited road graph.
  bestroute = null;
  bestdistance = Infinity;

  currentroute =
    startnode && typeof Route === "function"
      ? new Route(startnode, null)
      : null;

  navMode = false;
  solverRunning = false;

  // Return directly to road trimming.
  mapPanZoomMode = false;
  resetEdges();
  setMode(trimmodemode);

  showMessage("Back in edit mode. Trim roads, then run the solver again.");

  redraw();
  openlayersmap.render();
}

function showReportOut() {
    push();
    colorMode(RGB);
    resetMatrix(); // Keep the UI fixed on screen while the map is behind it

    // 1. DIM THE BACKGROUND
    fill(0, 0, 0, 150);
    rect(0, 0, width, height);

    // 2. DRAW THE DIALOG BOX
    let boxW = 400;
    let boxH = 450;
    let x = width / 2 - boxW / 2;
    let y = height / 2 - boxH / 2;

    fill(20, 27, 36); // Modern slate to match the header
    stroke(255, 50);
    strokeWeight(2);
    rect(x, y, boxW, boxH, 15);

    // 3. TITLE
    fill(255);
    noStroke();
    textAlign(CENTER, TOP);
    textSize(28);
    textStyle(BOLD);
    text("Route Summary", width / 2, y + 30);

    // Decorative underline
    stroke(255, 100);
    line(width / 2 - 50, y + 70, width / 2 + 50, y + 70);
    noStroke();

    // 4. STATS (Converting meters to miles)
    textSize(14);
    fill(200);

    text("Route style", width / 2, y + 88);
    fill(255);
    textSize(18);
    text(lastRouteProfileName || getActiveRouteProfile().label, width / 2, y + 112);

    // Total Unique Roads
    fill(200);
    textSize(15);
    text("Total unique distance", width / 2, y + 145);
    fill(255);
    textSize(22);
 	let totalDistMiles = (totalRoadsDist / 1609.344).toFixed(1);
	text(`${totalDistMiles} mi`, width / 2, y + 170);

    // Final Route Length
    fill(200);
    textSize(15);
    text("Length of final route", width / 2, y + 215);
    fill(255);
    textSize(22);
    let finalRouteMiles = (bestdistance / 1609.344).toFixed(1);
	text(`${finalRouteMiles} mi`, width / 2, y + 240);

    // Efficiency
    fill(200);
    textSize(15);
    text("Efficiency", width / 2, y + 285);
    fill(0, 255, 120); // Bright green
    textSize(28);
    let efficiency = (bestdistance === 0) ? 0 : (totalRoadsDist / bestdistance * 100).toFixed(0);
    text(`${efficiency}%`, width / 2, y + 310);

   // 5. BACK TO EDIT AND DOWNLOAD BUTTONS
let btnW = 145;
let btnH = 50;
let gap = 20;
let leftBtnX = width / 2 - btnW - gap / 2;
let rightBtnX = width / 2 + gap / 2;
let btnY = y + 350;

let overBackButton =
  mouseX > leftBtnX &&
  mouseX < leftBtnX + btnW &&
  mouseY > btnY &&
  mouseY < btnY + btnH;

let overDownloadButton =
  mouseX > rightBtnX &&
  mouseX < rightBtnX + btnW &&
  mouseY > btnY &&
  mouseY < btnY + btnH;

// Back to Edit button
fill(overBackButton ? 60 : 20, overBackButton ? 55 : 15, overBackButton ? 50 : 10);
stroke(255);
rect(leftBtnX, btnY, btnW, btnH, 8);

fill(255);
noStroke();
textSize(16);
text("BACK TO EDIT", leftBtnX + btnW / 2, btnY + 32);

// Download button
fill(overDownloadButton ? 60 : 20, overDownloadButton ? 55 : 15, overDownloadButton ? 50 : 10);
stroke(255);
rect(rightBtnX, btnY, btnW, btnH, 8);

fill(255);
noStroke();
textSize(16);
text("DOWNLOAD GPX", rightBtnX + btnW / 2, btnY + 32);

if (overBackButton || overDownloadButton) {
  cursor(HAND);
} else {
  cursor(ARROW);
}

    pop();
}

function windowResized() {
    // Resize p5 canvas
    resizeCanvas(windowWidth, windowHeight - HEADER_H);
    canvas.position(0, HEADER_H);

    // Force map div size again
    const mapEl = document.getElementById('ol-map');
    if (mapEl) {
        mapEl.style.width = window.innerWidth + "px";
        mapEl.style.height = (window.innerHeight - HEADER_H) + "px";
    }

    // Tell OpenLayers to re-measure
    openlayersmap.updateSize();
}


// Add this to the very end of sketch.js

function acceptManualConnector() {
  if (!connectorStartNode || !connectorEndNode) {
    showMessage("Choose both connector endpoints first.");
    return;
  }

  const existingKey = nodeKey(
    connectorStartNode,
    connectorEndNode
  );

  if (existingKey && edgeByNodeKey.has(existingKey)) {
    showMessage("Those nodes are already connected.");
    return;
  }

  const manualWayId =
    "manual-connector-" + Date.now();

  const connectorEdge = new Edge(
    connectorStartNode,
    connectorEndNode,
    manualWayId,
    "Manual connector",
    ""
  );

  // Identify this edge so trimming can prioritize it
  connectorEdge.isManualConnector = true;

  edges.push(connectorEdge);

  totaledgedistance += connectorEdge.distance;
  totalRoadsDist = totaledgedistance;
  totaluniqueroads = edges.length;

  resetEdges();
  rebuildEdgeLookup();

  connectorStartNode = null;
  connectorEndNode = null;

  setMode(trimmodemode);

  showMessage("Manual connector added.");

  redraw();
  openlayersmap.render();
}

function keyPressed() {
	  // Polygon controls:
  // Mac Delete normally reports keyCode 8.
  // Forward Delete may report keyCode 46.
  if (roadAreaDrawInteraction) {
    if (keyCode === 8 || keyCode === 46) {
      roadAreaDrawInteraction.removeLastPoint();
      showMessage(
  "Last point removed • Delete: undo again • Escape: cancel • Double-click: finish",
  true
);
      return false;
    }

    if (keyCode === 27) {
      cancelRoadAreaDrawing();
      return false;
    }
  }
  // Hold ALT to temporarily pan/zoom the map
  if (keyCode === ALT) {
    canvas.elt.style.pointerEvents = "none";
    cursor("grab");
    return;
  }

  // Press C to begin adding a manual connector
  if (key === "c" || key === "C") {
    if (!startnode) {
      showMessage("Choose your normal route start node first.");
      return;
    }

    connectorStartNode = null;
    connectorEndNode = null;

    mapPanZoomMode = false;
    canvas.elt.style.pointerEvents = "auto";

    setMode(connectorMode);

    showMessage("Connector mode: choose the first node.");

    redraw();
    openlayersmap.render();
    return;
  }

  // Press Enter to accept the dashed connector
  if (keyCode === ENTER && mode === connectorMode) {
    acceptManualConnector();
    return;
  }
}

function keyReleased() {
    if (keyCode === ALT) {
        canvas.elt.style.pointerEvents = 'auto';
        cursor(ARROW);
    }
}
function undoTrim() {
  if (deletedEdgesStack.length === 0) {
    console.log("Nothing to undo!");
    showMessage("Nothing to undo.");
    return;
  }

  // Pop the most recent batch
  const batch = deletedEdgesStack.pop();
  if (!Array.isArray(batch) || batch.length === 0) return;

  // Restore edges
  for (const e of batch) {
    if (!edges.includes(e)) {
      edges.push(e);
    }

    if (e.from && Array.isArray(e.from.edges) && !e.from.edges.includes(e)) {
      e.from.edges.push(e);
    }
    if (e.to && Array.isArray(e.to.edges) && !e.to.edges.includes(e)) {
      e.to.edges.push(e);
    }

    if (e.from && !nodes.includes(e.from)) nodes.push(e.from);
    if (e.to && !nodes.includes(e.to)) nodes.push(e.to);
  }

  // Rebuild adjacency & counts cleanly
  resetEdges();

  showMessage(`Undo restored ${batch.length} segment(s).`);

  redraw();
  openlayersmap.render();
}

function getLiveTotalDistance() {
  let total = 0;

  for (const edge of edges) {
    if (
      !edge ||
      edge.isOptionalConnector ||
      edge.distance <= 0
    ) {
      continue;
    }

    total += edge.distance;
  }

  return total;
}
function buildRouteCues(route) {
  // -----------------------------
  // Helpers (copied from cue sheet)
  // -----------------------------
  function haversineMeters(a, b) {
    const R = 6371000;
    const lat1 = a.lat * Math.PI / 180;
    const lat2 = b.lat * Math.PI / 180;
    const dLat = (b.lat - a.lat) * Math.PI / 180;
    const dLon = (b.lon - a.lon) * Math.PI / 180;
    const s1 = Math.sin(dLat / 2);
    const s2 = Math.sin(dLon / 2);
    const h = s1 * s1 + Math.cos(lat1) * Math.cos(lat2) * s2 * s2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  function bearingDeg(a, b) {
    const lat1 = (a.lat * Math.PI) / 180;
    const lat2 = (b.lat * Math.PI) / 180;
    const dLon = ((b.lon - a.lon) * Math.PI) / 180;

    const y = Math.sin(dLon) * Math.cos(lat2);
    const x =
      Math.cos(lat1) * Math.sin(lat2) -
      Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);

    let brng = (Math.atan2(y, x) * 180) / Math.PI;
    return (brng + 360) % 360;
  }

  function turnDeltaSigned(inBear, outBear) {
    let d = outBear - inBear;
    while (d > 180) d -= 360;
    while (d < -180) d += 360;
    return d;
  }

  function keyForPair(a, b) {
    if (typeof nodeKey === "function") return nodeKey(a, b);
    return null;
  }

  function edgeBetween(a, b) {
    const k = keyForPair(a, b);
    if (k && edgeByNodeKey && edgeByNodeKey.has(k)) return edgeByNodeKey.get(k);
    return null;
  }

  function roadLabelForEdge(e) {
    if (!e) return "road";
    if (e.name && e.ref) return `${e.name} (${e.ref})`;
    if (e.name) return e.name;
    if (e.ref) return e.ref;
    return "road";
  }

  function classify(delta) {
    const ad = Math.abs(delta);
    if (ad >= 150) return "U-turn";
    if (ad < 25) return "Continue";
    if (delta > 0) return ad > 100 ? "Sharp right" : "Right";
    return ad > 100 ? "Sharp left" : "Left";
  }

  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  function compactSamePoint(points) {
    const out = [];
    for (const p of points) {
      if (!p || p.lat == null || p.lon == null) continue;
      const last = out[out.length - 1];
      if (!last || String(last.lat) !== String(p.lat) || String(last.lon) !== String(p.lon)) {
        out.push(p);
      }
    }
    return out;
  }

  const pts = compactSamePoint(route && route.waypoints ? route.waypoints : []);
  const cues = [];

  if (pts.length < 2) return cues;

  // Start cue
  cues.push({
    idx: 0,
    distanceM: 0,
    type: "Start",
    text: "Start route"
  });

  let cum = 0;
  const cumAt = [0];
  for (let i = 1; i < pts.length; i++) {
    cum += haversineMeters(pts[i - 1], pts[i]);
    cumAt[i] = cum;
  }

  // Turn cues
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const next = pts[i + 1];

    const inBear = bearingDeg(prev, curr);
    const outBear = bearingDeg(curr, next);
    const delta = turnDeltaSigned(inBear, outBear);
    const ad = Math.abs(delta);

    const prevEdge = edgeBetween(prev, curr);
    const nextEdge = edgeBetween(curr, next);
    const prevName = roadLabelForEdge(prevEdge);
    const nextName = roadLabelForEdge(nextEdge);

    const roadChanged = prevName !== nextName;
    const turnType = classify(delta);

    // Cue conditions:
    // - always U-turns
    // - meaningful turns
    // - road-name changes with at least slight direction change
    if (turnType === "Continue" && !roadChanged) continue;
    if (turnType === "Continue" && roadChanged && ad < 12) continue;

    let text;
    if (turnType === "U-turn") {
      text = `U-turn and continue on ${nextName}`;
    } else if (turnType === "Continue") {
      text = `Continue onto ${nextName}`;
    } else {
      text = `${turnType} onto ${nextName}`;
    }

    cues.push({
      idx: i,
      distanceM: cumAt[i],
      type: turnType,
      text,
      delta,
      from: prevName,
      to: nextName
    });
  }

  // Finish cue
  cues.push({
    idx: pts.length - 1,
    distanceM: cumAt[pts.length - 1] || cum,
    type: "Finish",
    text: "Finish route"
  });

  return cues;
}

function downloadCueSheetTXT() {
  const route = bestroute || currentroute;
  if (!route || !route.waypoints || route.waypoints.length < 2) {
    showMessage("No route yet. Build a route first.");
    return;
  }

  const cues = buildRouteCues(route);

  function mi(m) { return (m / 1609.344).toFixed(2); }

  const lines = [];
  lines.push("RunEveryStreet Cue Sheet");
  lines.push("========================");
  lines.push("");
  lines.push(`Total route: ${mi(route.distance || 0)} mi`);
  lines.push(`Cues: ${cues.length}`);
  lines.push("");

  for (const c of cues) {
    lines.push(`${mi(c.distanceM)} mi - ${c.text}`);
  }

  saveStrings(lines, "route_cues.txt");
  showMessage("Cue sheet downloaded.");
}

function downloadGPX() {
  const route = bestroute || currentroute;
  if (!route || !route.waypoints || route.waypoints.length < 2) {
    showMessage("No route yet. Build a route first.");
    return;
  }

  const cues = buildRouteCues(route);
  const cueByIdx = new Map();
  for (const c of cues) {
    // If multiple cues land on same point, join them
    if (!cueByIdx.has(c.idx)) cueByIdx.set(c.idx, []);
    cueByIdx.get(c.idx).push(c.text);
  }

  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/\"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  const pts = route.waypoints.filter(p => p && p.lat != null && p.lon != null);
  const now = new Date();

  let xml = `<?xml version="1.0" encoding="UTF-8"?>
`;
  xml += `<gpx version="1.1" creator="RunEveryStreet" xmlns="http://www.topografix.com/GPX/1/1">
`;
  xml += `  <metadata><name>Every Single Street</name></metadata>
`;
  xml += `  <trk><name>Every Single Street</name><trkseg>
`;

  for (let i = 0; i < pts.length; i++) {
    const pt = pts[i];
    const time = new Date(now.getTime() + i * 10000).toISOString();
    const cueTexts = cueByIdx.get(i);

    xml += `    <trkpt lat="${esc(pt.lat)}" lon="${esc(pt.lon)}">`;
    xml += `<ele>0</ele><time>${time}</time>`;

    // GPX trackpoint cues: COROS may or may not show text, but this is the cleanest place to embed it.
    if (cueTexts && cueTexts.length) {
      const cue = cueTexts.join(" / ");
      xml += `<name>${esc(cue)}</name><desc>${esc(cue)}</desc>`;
    }

    xml += `</trkpt>
`;
  }

  xml += `  </trkseg></trk>
`;
  xml += `</gpx>`;

  // Use a direct Blob download instead of p5 saveStrings().
  // This prevents browsers/p5 from changing the file to .gpx.txt.
  const blob = new Blob([xml], { type: "application/gpx+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "route_coros_trk_cues.gpx";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);

  showMessage("GPX downloaded.");
}

// --- Export current cleaned graph for external Blossom/Postman solving ---
function exportPostmanBundle() {
  if (!nodes || !edges || nodes.length === 0 || edges.length === 0) {
    showMessage("No graph loaded yet. Load roads first.");
    return;
  }

  if (!startnode) {
    showMessage("Set a start node first.");
    return;
  }

  // Make sure current trimming/orphan cleanup is reflected.
  resetEdges();
  removeOrphans();
  resetEdges();
  rebuildEdgeLookup();

  const data = {
    version: 1,
    createdAt: new Date().toISOString(),
    startNodeId: getNodeId(startnode),
    nodes: nodes.map(n => ({
      id: getNodeId(n),
      lat: Number(n.lat),
      lon: Number(n.lon),
      degree: n.edges ? n.edges.length : 0
    })),
    edges: edges.map((e, idx) => ({
      id: String(idx),
      from: getNodeId(e.from),
      to: getNodeId(e.to),
      distance: Number(e.distance),
      wayid: e.wayid || "",
      name: e.name || "",
      ref: e.ref || ""
    }))
  };

  saveStrings([JSON.stringify(data, null, 2)], "postman_graph.json");
  showMessage("Exported postman_graph.json");
}


function logDegreeHistogram(label) {
  const hist = {};
  let odd = 0;
  let dead = 0;

  for (const n of nodes) {
    const d = n.edges ? n.edges.length : 0;
    hist[d] = (hist[d] || 0) + 1;
    if (d % 2 === 1) odd++;
    if (d === 1) dead++;
  }

  console.log(`[${label}] nodes=${nodes.length} edges=${edges.length} odd=${odd} deadEnds=${dead} degreeHist=`, hist);
}

function runOverpassQuery(query, onSuccess, onError) {
     const endpoints = [
    "https://overpass.private.coffee/api/interpreter",
    "https://maps.vk.com/osm/tools/overpass/api/interpreter"
  ];

  // Try the North America server first for trips in the lower 48.
  if (mapminlat >= 24 && mapmaxlat <= 50 &&
      mapminlon >= -125 && mapmaxlon <= -66) {
    endpoints.unshift("https://ovp.dresel.systems/api-na/interpreter");
  }

  const requestTimeoutMs = 60000;

  // Remove the old saved preference. A server that worked
  // once can be slow or unavailable the next time the app opens.
  try {
    localStorage.removeItem(
      "preferredOverpassEndpoint"
    );
  } catch (error) {
    console.warn(
      "Could not clear preferred OSM server:",
      error
    );
  }

  async function loadFromEndpoint(url) {
    const controller = new AbortController();
    let timedOut = false;

    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, requestTimeoutMs);

    try {
      console.log("Trying Overpass:", url);

      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type":
            "application/x-www-form-urlencoded;charset=UTF-8"
        },
        body: "data=" + encodeURIComponent(query),
        signal: controller.signal
      });

      if (!response.ok) {
        throw new Error(
          `HTTP ${response.status} from ${url}`
        );
      }

      const responseText = await response.text();
      const parser = new DOMParser();

      const responseXml =
        parser.parseFromString(
          responseText,
          "text/xml"
        );

      const parseError =
        responseXml.querySelector("parsererror");

      const overpassError =
        responseXml.querySelector("remark, error");

      const osmRoot =
        responseXml.querySelector("osm");

      if (
        parseError ||
        overpassError ||
        !osmRoot
      ) {
        const errorMessage =
          overpassError?.textContent?.trim() ||
          parseError?.textContent?.trim() ||
          "Invalid or incomplete Overpass response";

        throw new Error(errorMessage);
      }

      return responseText;
    } catch (error) {
      if (timedOut) {
        throw new Error(
          `Timed out after ${requestTimeoutMs / 1000} seconds`
        );
      }

      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async function tryEndpoints() {
    let lastError = null;

    for (const url of endpoints) {
      try {
        const responseText =
          await loadFromEndpoint(url);

        // Keep road parsing outside the request catch.
        // A local JavaScript bug must not be mislabeled
        // as another OSM server failure.
        try {
          onSuccess(responseText);
        } catch (processingError) {
          console.error(
            "Road processing failed:",
            processingError
          );

          onError(processingError);
        }

        return;
      } catch (error) {
        lastError = error;

        console.warn(
          "Overpass endpoint failed:",
          url,
          error
        );

        showMessage(
          "OSM server did not respond. Trying a backup..."
        );
      }
    }

    onError(
      lastError ||
      new Error("All Overpass endpoints failed")
    );
  }

  tryEndpoints();
}

 
function triggerIngest() {
  // keep the visible button from leaving the map in a weird state
  getOverpassData();
}
function togglePanTrim() {
  mapPanZoomMode = !mapPanZoomMode;
  applyInputMode();
}

function applyInputMode() {
  const btn = document.getElementById("mode-toggle");
  const undoBtn = document.getElementById("undo-btn");

  // If p5 canvas does not exist yet, just update button text if possible and exit.
  if (!canvas || !canvas.elt) {
    if (btn) btn.textContent = `MODE: ${mapPanZoomMode ? "PAN/ZOOM" : "TRIM/EDIT"}`;
    return;
  }

  if (mapPanZoomMode) {
    canvas.elt.style.pointerEvents = "none"; // map gets mouse/touch
    if (btn) btn.textContent = "MODE: PAN/ZOOM";
  } else {
    canvas.elt.style.pointerEvents = "auto"; // p5 gets mouse/touch for trim/select
    if (btn) btn.textContent = "MODE: TRIM/EDIT";
  }

  // Show undo only when trimming exists / relevant
  if (undoBtn) {
    undoBtn.style.display = (mode === trimmodemode) ? "inline-block" : "none";
  }
}

function drawStartNodeHighlight() {
  if (!startnode) return;

  const coord = ol.proj.fromLonLat([startnode.lon, startnode.lat]);
  const pix = openlayersmap.getPixelFromCoordinate(coord);
  if (!pix) return;

  push();
  colorMode(RGB);
  fill(0, 255, 0);
  stroke(255);
  strokeWeight(2);
  ellipse(pix[0], pix[1], 15, 15);
  pop();
}

function handleTrimming() {
  if (
    closestedgetomouse < 0 ||
    closestedgetomouse >= edges.length
  ) {
    return;
  }

  const undoBatch = [];

  // Remove the explicitly clicked segment.
  const removedEdge =
    edges.splice(
      closestedgetomouse,
      1
    )[0];

  if (!removedEdge) return;

  undoBatch.push(removedEdge);

  // Unlink the segment from both endpoint nodes.
  if (
    removedEdge.from &&
    Array.isArray(removedEdge.from.edges)
  ) {
    const index =
      removedEdge.from.edges.indexOf(
        removedEdge
      );

    if (index !== -1) {
      removedEdge.from.edges.splice(
        index,
        1
      );
    }
  }

  if (
    removedEdge.to &&
    Array.isArray(removedEdge.to.edges)
  ) {
    const index =
      removedEdge.to.edges.indexOf(
        removedEdge
      );

    if (index !== -1) {
      removedEdge.to.edges.splice(
        index,
        1
      );
    }
  }

  // Remove nodes that no longer have any segments.
  // Preserve the selected start node.
  nodes = nodes.filter(
    node =>
      node === startnode ||
      (
        Array.isArray(node.edges) &&
        node.edges.length > 0
      )
  );

  // Save the remaining edges before automatic cleanup
  // so Undo can restore the entire removed branch.
  const edgesBefore = new Set(edges);

  // Follow the green path from the start to determine
  // whether it eventually reaches a normal road.
  let startCanReachRequiredRoad = false;

  if (startnode) {
    const visitedNodes =
      new Set([startnode]);

    const stack = [startnode];

    while (
      stack.length > 0 &&
      !startCanReachRequiredRoad
    ) {
      const node = stack.pop();

      if (!Array.isArray(node.edges)) {
        continue;
      }

      for (const edge of node.edges) {
        if (
          !edge ||
          !edges.includes(edge)
        ) {
          continue;
        }

        if (!edge.isOptionalConnector) {
          startCanReachRequiredRoad = true;
          break;
        }

        const nextNode =
          edge.OtherNodeofEdge(node);

        if (
          nextNode &&
          !visitedNodes.has(nextNode)
        ) {
          visitedNodes.add(nextNode);
          stack.push(nextNode);
        }
      }
    }
  }

  // Run the normal orphan cleanup when the selected
  // path genuinely connects to the road network.
  //
  // If the path only comes close without intersecting,
  // skip this to prevent all roads from disappearing.
  if (startCanReachRequiredRoad) {
    removeOrphans();
  }

  // Add automatically removed orphan segments to
  // the same Undo operation.
  for (const edge of edgesBefore) {
    if (!edges.includes(edge)) {
      undoBatch.push(edge);
    }
  }

  deletedEdgesStack.push(undoBatch);
  closestedgetomouse = -1;

  showMessage(
    `Road removed. ${undoBatch.length} segment(s) affected. Undo available.`
  );

  redraw();
  openlayersmap.render();
}


function precomputeDistToStart() {
  if (!startnode || typeof dijkstra !== "function") return;
  const res = dijkstra(startnode);
  distToStartCache = res && res.distances ? res.distances : null;
}

// Dijkstra over current graph.
// Returns { distances: Map<Node, number>, previousEdge: Map<Node, Edge> }
function dijkstra(source) {
  const distances = new Map();
  const previousEdge = new Map();
  const visited = new Set();

  for (const n of nodes) distances.set(n, Infinity);
  distances.set(source, 0);

  // Simple priority queue; okay for neighborhood-size graphs.
  const queue = [{ node: source, dist: 0 }];

  while (queue.length > 0) {
    // Find smallest distance item.
    let bestIdx = 0;
    for (let i = 1; i < queue.length; i++) {
      if (queue[i].dist < queue[bestIdx].dist) bestIdx = i;
    }

    const item = queue.splice(bestIdx, 1)[0];
    const u = item.node;

    if (visited.has(u)) continue;
    visited.add(u);

    if (!u.edges) continue;

    for (const e of u.edges) {
      if (!e || e.distance <= 0) continue;
      const v = e.OtherNodeofEdge ? e.OtherNodeofEdge(u) : (e.from === u ? e.to : e.from);
      if (!v) continue;

      const alt = distances.get(u) + e.distance;
      if (alt < (distances.get(v) ?? Infinity)) {
        distances.set(v, alt);
        previousEdge.set(v, e);
        queue.push({ node: v, dist: alt });
      }
    }
  }

  return { distances, previousEdge };
}

function getPathEdges(a, b) {
  const res = dijkstra(a);
  const prev = res.previousEdge;
  const path = [];

  let cur = b;
  const guard = new Set();

  while (cur && cur !== a) {
    if (guard.has(cur)) {
      console.warn("Loop while reconstructing shortest path", a, b);
      break;
    }
    guard.add(cur);

    const e = prev.get(cur);
    if (!e) {
      console.warn("No path edge while reconstructing", a, b);
      break;
    }

    path.push(e);
    cur = e.OtherNodeofEdge(cur);
  }

  path.reverse();
  return path;
}
