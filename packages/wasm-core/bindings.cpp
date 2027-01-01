// bindings.cpp — extracted verbatim from slicer_core.cpp (pure code move; no behavior change).
//  The embind block plus the small wrappers it binds (heap/config probes + the stage-20 painting selector wiring).
#include "thread_limit.h"
#include <algorithm>
#include "mesh_boolean.h"
#include "arachne_bridge.h"
#include "config_bridge.h"
#include "contour_phase.h"
#include "support_phase.h"
#include "travel_phase.h"
#include "emit.h"
#include "fill_bridge.h"
#include "selector_bridge.h"
#include "slice_api.h"
#include "slice_cnc.h"
#include "stl_parse.h"
#include "stream_sink.h"
#include "treesupport_bridge.h"

#include <emscripten/bind.h>
#include <emscripten/heap.h>
#include <emscripten/val.h>
#include <algorithm>
#include <array>
#include <cmath>
#include <map>
#include <vector>

// Stage 12: exposes and proves that the real config subsystem is linked into the main module (prevents dead-stripping + used by the node checks).
static double heap_size() { return (double)emscripten_get_heap_size(); }   // stage 30: current WASM heap size in bytes (= the peak)
static int config_option_count() { return config_bridge::option_count(); }
static std::string config_option_default(const std::string& key) { return config_bridge::option_default(key); }

// ---- Stage 20: kernel wiring for manual support painting (TriangleSelector) ----
// The selector is built from a welded mesh under the same transform as slice() (XY bbox centered, minZ=0) -> facet indices and
// coordinates match the slices. The viewer calls selector_prepare(stl) once on load -> selector_paint per drag -> slice().
static bool prepare_selector(em::val stl, bool keep_paint) {
  std::vector<uint8_t> bytes = em::convertJSArrayToNumberVector<uint8_t>(stl);
  std::vector<Triangle> triangles = parse_stl(bytes);
  if (triangles.empty()) {
    selector_bridge::construct({}, {});
    return false;
  }
  double minx=1e18;
  double miny=1e18;
  double minz=1e18;
  double maxx=-1e18;
  double maxy=-1e18;
  double maxz=-1e18;
  for (auto& triangle:triangles) for (int k=0;k<3;++k){
    minx=std::min(minx,(double)triangle.vertices[k].x);
    maxx=std::max(maxx,(double)triangle.vertices[k].x);
    miny=std::min(miny,(double)triangle.vertices[k].y);
    maxy=std::max(maxy,(double)triangle.vertices[k].y);
    minz=std::min(minz,(double)triangle.vertices[k].z);
    maxz=std::max(maxz,(double)triangle.vertices[k].z);
  }
  // Stage 28 P2: matches the slicing default (auto_center=false) — no XY realignment, only Z seating (trusting the viewer coordinates).
  // weld: dedup vertices (quantized, EXACT tuple key — an XOR hash collides and destroys topology)
  //  preserving triangle order → facet i == parse order i (viewer raycast face index match).
  std::vector<float> vertices;
  std::vector<int> indices;
  std::map<std::array<long long,3>,int> vertexIdByKey;
  auto addVertex=[&](double x,double y,double z)->int{
    std::array<long long,3> key{ (long long)std::llround(x*1e4), (long long)std::llround(y*1e4), (long long)std::llround(z*1e4) };
    auto it=vertexIdByKey.find(key);
    if(it!=vertexIdByKey.end()) return it->second;
    int vertexId=(int)(vertices.size()/3);
    vertices.push_back((float)x);
    vertices.push_back((float)y);
    vertices.push_back((float)z);
    vertexIdByKey[key]=vertexId;
    return vertexId;
  };
  for (auto& triangle:triangles) for (int k=0;k<3;++k)
    indices.push_back(addVertex(triangle.vertices[k].x, triangle.vertices[k].y, triangle.vertices[k].z-minz));   // stage 28: XY as-is (viewer coordinates), Z seated
  if (keep_paint) return selector_bridge::reconstruct_keeping_paint(vertices, indices);
  selector_bridge::construct(vertices, indices);
  return false;
}
static void selector_prepare(em::val stl) { prepare_selector(stl, false); }
// The same registration, except the marks survive it — for the case where the model did not change, only where it is.
static bool selector_reprepare(em::val stl) { return prepare_selector(stl, true); }
// The bridge is addressed by EnforcerBlockerType state (1..16) now that MMU extruders can be painted too, but the
// existing JS API is boolean (enforcer=true / blocker=false). embind coerces a JS boolean to an int as 1/0, so
// keeping the bool wrappers is what makes the old calls mean the same thing — false must stay BLOCKER (2), not
// NONE (0). The *_state twins below are the way to reach Extruder3..16.
static int selector_state_of(bool enforcer) {
  if (enforcer) return selector_bridge::STATE_ENFORCER;
  return selector_bridge::STATE_BLOCKER;
}
static void selector_paint_shape(int facet, float hitX,float hitY,float hitZ, float cameraX,float cameraY,float cameraZ, float radius, int state, int cursor) {
  // The bridge accepts STATE_NONE (it is the eraser), but this entry point deliberately does not pass it through:
  // a JS `false` arrives here as the int 0, so a boolean that leaked into the state argument would ERASE the brushed
  // facets instead of doing nothing. Erasing goes through selector_erase below, whose signature has no state at all.
  if (state == selector_bridge::STATE_NONE) return;
  selector_bridge::paint(facet, hitX,hitY,hitZ, cameraX,cameraY,cameraZ, radius, state, cursor);
}
// The capsule swept between the previous stroke sample (previous*) and this one (current*) — same NONE rule as the brush above,
// and the same erase twin below, because a shift+drag has to be continuous for exactly the reason a paint drag does.
static void selector_paint_stroke(int facet, float previousX,float previousY,float previousZ, float currentX,float currentY,float currentZ,
                                  float cameraX,float cameraY,float cameraZ, float radius, int state, int cursor) {
  if (state == selector_bridge::STATE_NONE) return;
  selector_bridge::paint_stroke(facet, previousX,previousY,previousZ, currentX,currentY,currentZ, cameraX,cameraY,cameraZ, radius, state, cursor);
}
static void selector_erase_stroke(int facet, float previousX,float previousY,float previousZ, float currentX,float currentY,float currentZ,
                                  float cameraX,float cameraY,float cameraZ, float radius, int cursor) {
  selector_bridge::paint_stroke(facet, previousX,previousY,previousZ, currentX,currentY,currentZ, cameraX,cameraY,cameraZ, radius, selector_bridge::STATE_NONE, cursor);
}
static void selector_paint_state(int facet, float hitX,float hitY,float hitZ, float cameraX,float cameraY,float cameraZ, float radius, int state) {
  selector_paint_shape(facet, hitX,hitY,hitZ, cameraX,cameraY,cameraZ, radius, state, selector_bridge::CURSOR_SPHERE);
}
// Erase = paint STATE_NONE, returning the brushed facets to the default extruder (upstream's shift+drag eraser).
// It is a separate function rather than "paint with state 0" precisely because of the coercion above: with no state
// parameter there is nothing for a stray boolean to turn into NONE, so the erase can only be reached on purpose.
static void selector_erase(int facet, float hitX,float hitY,float hitZ, float cameraX,float cameraY,float cameraZ, float radius) {
  selector_bridge::paint(facet, hitX,hitY,hitZ, cameraX,cameraY,cameraZ, radius, selector_bridge::STATE_NONE, selector_bridge::CURSOR_SPHERE);
}
// The erase twin of selector_paint_shape: the cursor shape has to reach the eraser too, or shift+drag with the
// circle brush would rub out the far side of a wall the paint brush never touched.
static void selector_erase_shape(int facet, float hitX,float hitY,float hitZ, float cameraX,float cameraY,float cameraZ, float radius, int cursor) {
  selector_bridge::paint(facet, hitX,hitY,hitZ, cameraX,cameraY,cameraZ, radius, selector_bridge::STATE_NONE, cursor);
}
static void selector_paint(int facet, float hitX,float hitY,float hitZ, float cameraX,float cameraY,float cameraZ, float radius, bool enforcer) {
  selector_paint_state(facet, hitX,hitY,hitZ, cameraX,cameraY,cameraZ, radius, selector_state_of(enforcer));
}
// The fill tools. Same NONE rule as the brush: the painting entry point refuses state 0 and each has its own erase
// twin with no state argument, so the eraser keeps working with every tool instead of silently doing nothing.
static void selector_seed_fill(int facet, float hitX,float hitY,float hitZ, float angle_deg, int state) {
  if (state == selector_bridge::STATE_NONE) return;
  selector_bridge::seed_fill(facet, hitX,hitY,hitZ, angle_deg, state);
}
static void selector_seed_fill_erase(int facet, float hitX,float hitY,float hitZ, float angle_deg) {
  selector_bridge::seed_fill(facet, hitX,hitY,hitZ, angle_deg, selector_bridge::STATE_NONE);
}
static void selector_bucket_fill(int facet, float hitX,float hitY,float hitZ, float angle_deg, bool propagate, int state) {
  if (state == selector_bridge::STATE_NONE) return;
  selector_bridge::bucket_fill(facet, hitX,hitY,hitZ, angle_deg, propagate, state);
}
static void selector_bucket_fill_erase(int facet, float hitX,float hitY,float hitZ, float angle_deg, bool propagate) {
  selector_bridge::bucket_fill(facet, hitX,hitY,hitZ, angle_deg, propagate, selector_bridge::STATE_NONE);
}
// 3mf painting import. The hex strings arrive as ONE newline-joined blob rather than an array of strings on
// purpose: embind cannot pass a std::vector<std::string> without registering a vector type, and the JS side already
// has to build the parallel facet-index array — a single join() there costs one allocation and keeps the binding
// layer free of an extra registered type nothing else would use.
static int selector_import_paint(em::val facets_array, std::string hex_joined) {
  std::vector<int> facets = em::convertJSArrayToNumberVector<int>(facets_array);
  if (facets.empty()) return 0;
  std::vector<std::string> hex;
  hex.reserve(facets.size());
  for (size_t start = 0; start <= hex_joined.size(); ) {
    const size_t end = hex_joined.find('\n', start);
    if (end == std::string::npos) {
      hex.push_back(hex_joined.substr(start));
      break;
    }
    hex.push_back(hex_joined.substr(start, end - start));
    start = end + 1;
  }
  // A length mismatch means the two halves of the pair came apart somewhere; the bridge rejects it rather than
  // pairing facets with the wrong trees, and that is exactly the outcome wanted here too.
  return selector_bridge::apply_paint_hex(facets, hex);
}
// 3mf painting export — the reverse of selector_import_paint, on the same pairing contract: a parallel facet-index
// array plus ONE '\n'-joined hex blob, because embind cannot return a std::vector<std::string> without registering
// a vector type nothing else uses. facets[i] pairs with the i-th line of hex.
static em::val selector_export_paint() {
  const std::vector<std::pair<int, std::string>> painted = selector_bridge::export_paint_hex();
  em::val facets = em::val::array();
  std::string hex_joined;
  for (size_t i = 0; i < painted.size(); ++i) {
    facets.set(i, painted[i].first);
    if (i) hex_joined += '\n';
    hex_joined += painted[i].second;
  }
  em::val out = em::val::object();
  out.set("facets", facets);
  out.set("hex", hex_joined);
  return out;
}
// Brush-wide modes, set once rather than carried on every stroke — upstream keeps both on the gizmo for the same
// reason. `overhangLimitDeg` 0 turns the overhang restriction off; `enabled` false makes the section plane clip nothing.
static void selector_set_overhang_limit(float overhangLimitDeg) { selector_bridge::set_overhang_limit(overhangLimitDeg); }
static void selector_set_clip_plane(float normalX, float normalY, float normalZ, float offset, bool enabled) {
  selector_bridge::set_clip_plane(normalX, normalY, normalZ, offset, enabled);
}
// What a fill WOULD select, without applying it (upstream draws this on hover in a lighter shade). No state
// argument at all: a preview marks nothing, so there is no NONE for a stray boolean to become.
static em::val selector_fill_preview(int facet, float hitX,float hitY,float hitZ, float angle_deg, int mode) {
  return to_f32(selector_bridge::fill_preview(facet, hitX,hitY,hitZ, angle_deg, mode));
}
static void selector_fill_preview_clear() { selector_bridge::fill_preview_clear(); }
static void selector_clear() { selector_bridge::clear(); }
static int  selector_facet_count() { return selector_bridge::facet_count(); }
static int  selector_painted_count_state(int state) { return selector_bridge::painted_count(state); }
static int  selector_painted_count(bool enforcer) { return selector_painted_count_state(selector_state_of(enforcer)); }
static em::val selector_overlay_state(int state) { return to_f32(selector_bridge::overlay(state)); }
static em::val selector_overlay(bool enforcer) { return selector_overlay_state(selector_state_of(enforcer)); }
static em::val selector_project_counts_state(em::val planeHeightsValue, int state) {   // debug: #polys per z
  std::vector<double> planeHeights = em::convertJSArrayToNumberVector<double>(planeHeightsValue);
  auto projectedLayers = selector_bridge::project_layers(planeHeights, state);
  std::vector<float> counts;
  counts.reserve(projectedLayers.size());
  for (auto& layer : projectedLayers) counts.push_back((float)layer.size());
  return to_f32(counts);
}
static em::val selector_project_counts(em::val planeHeightsValue, bool enforcer) {
  return selector_project_counts_state(planeHeightsValue, selector_state_of(enforcer));
}

// ---- the tree support's branches outside the kernel (support_phase.h); the worker drives these around two slice() calls
static void support_phase_mode(int mode) {
  if (mode == support_phase::OFF) support_phase::reset();
  else support_phase::mode = mode;
}
static void support_phase_full_volumes(bool on) { support_phase::fullVolumes = on; }
// tests: the hash of the Voronoi diagrams built with FastInt (voronoi_fast_int_hash.cpp)
void voronoi_fast_int_hash(int outlines, long &vertices, char hash_hex[17]);
static em::val voronoi_fast_int_hash_value(int outlines) {
  long vertices = 0;
  char hash_hex[17];
  voronoi_fast_int_hash(outlines, vertices, hash_hex);
  em::val result = em::val::object();
  result.set("vertices", double(vertices));
  result.set("hash", std::string(hash_hex));
  return result;
}
static em::val rings_view(const support_phase::Rings& rings) {
  em::val out = em::val::object();
  out.set("layerRingStart", em::val(em::typed_memory_view(rings.layerRingStart.size(), rings.layerRingStart.data())));
  out.set("ringStart", em::val(em::typed_memory_view(rings.ringStart.size(), rings.ringStart.data())));
  out.set("points", em::val(em::typed_memory_view(rings.points.size(), rings.points.data())));
  return out;
}
// views into the kernel's heap (no copy): valid until the next kernel call that allocates
static em::val support_phase_request() {
  const support_phase::Request& request = support_phase::request;
  em::val out = em::val::object();
  out.set("outlines", rings_view(request.outlines));
  out.set("layerZ", em::val(em::typed_memory_view(request.layerZ.size(), request.layerZ.data())));
  out.set("tips", em::val(em::typed_memory_view(request.tips.size(), request.tips.data())));
  out.set("supportLayers", request.supportLayers);
  out.set("layerHeight", request.layerHeight);
  out.set("xyDistance", request.xyDistance);
  out.set("maxMove", request.maxMove);
  out.set("minRadius", request.minRadius);
  out.set("branchRadius", request.branchRadius);
  out.set("radiusIncreasePerLayer", request.radiusIncreasePerLayer);
  out.set("lineWidth", request.lineWidth);
  out.set("tipLayers", request.tipLayers);
  out.set("zDistanceTopLayers", request.zDistanceTopLayers);
  out.set("zDistanceBottomLayers", request.zDistanceBottomLayers);
  out.set("bedMinX", request.bedMinX);
  out.set("bedMinY", request.bedMinY);
  out.set("bedMaxX", request.bedMaxX);
  out.set("bedMaxY", request.bedMaxY);
  return out;
}
// the support body per layer, in the request's frame and ring layout; the next slice() is the INJECT one
static void support_phase_inject(em::val layerRingStart, em::val ringStart, em::val points) {
  support_phase::injected.layerRingStart = em::convertJSArrayToNumberVector<unsigned>(layerRingStart);
  support_phase::injected.ringStart = em::convertJSArrayToNumberVector<unsigned>(ringStart);
  support_phase::injected.points = em::convertJSArrayToNumberVector<float>(points);
  support_phase::mode = support_phase::INJECT;
}

// ---- PASS1's union outside the kernel (contour_phase.h); the worker drives these around two slice() calls
static void contour_phase_mode(int mode) {
  contour_phase::mode = mode;
  if (mode == contour_phase::OFF) {
    contour_phase::loops.clear();
    contour_phase::contours.clear();
    contour_phase::result.clear();
    contour_phase::input = contour_phase::GpuInput();
    std::vector<float>().swap(contour_phase::mesh_triangles);
    std::vector<double>().swap(contour_phase::mesh_planes);
    contour_phase::open_layers.clear();
  }
}
// views into the kernel's heap (no copy): valid until the next contour_phase call
static em::val contour_gpu_input() {
  contour_phase::build_gpu_input();
  const contour_phase::GpuInput& input = contour_phase::input;
  em::val out = em::val::object();
  out.set("ms", input.buildMs);
  out.set("layerCount", input.layerCount);
  out.set("segmentCount", input.segmentCount);
  out.set("cellCount", input.cellCount);
  out.set("polygonCount", input.polygonCount);
  out.set("cellEntryCount", input.cellEntryCount);
  out.set("points", em::val(em::typed_memory_view(input.points.size(), input.points.data())));
  out.set("layerInfo", em::val(em::typed_memory_view(input.layerInfo.size(), input.layerInfo.data())));
  out.set("layerStart", em::val(em::typed_memory_view(input.layerStart.size(), input.layerStart.data())));
  out.set("polyInfo", em::val(em::typed_memory_view(input.polyInfo.size(), input.polyInfo.data())));
  out.set("polyLayer", em::val(em::typed_memory_view(input.polyLayer.size(), input.polyLayer.data())));
  return out;
}
static em::val contour_result_buffer(int pieceCount) {
  contour_phase::result.resize((size_t)std::max(0, pieceCount) * 4);
  return em::val(em::typed_memory_view(contour_phase::result.size(), contour_phase::result.data()));
}
// MESH: views of the seated triangles and the layer planes (valid until the next contour_phase call)
static em::val contour_mesh() {
  em::val out = em::val::object();
  out.set("tris", em::val(em::typed_memory_view(contour_phase::mesh_triangles.size(), contour_phase::mesh_triangles.data())));
  out.set("planes", em::val(em::typed_memory_view(contour_phase::mesh_planes.size(), contour_phase::mesh_planes.data())));
  return out;
}
// MESH: the layer count and a view the caller fills with each layer's origin (min x, min y in kernel units)
static em::val contour_origin_buffer(int layerCount) {
  contour_phase::set_layer_count(layerCount);
  return em::val(em::typed_memory_view(contour_phase::input.layerMin.size(), contour_phase::input.layerMin.data()));
}
// MESH: a view the caller sets to 1 for every layer whose chains the GPU did not close (after contour_origin_buffer)
static em::val contour_open_layers() {
  return em::val(em::typed_memory_view(contour_phase::open_layers.size(), contour_phase::open_layers.data()));
}
static em::val contour_assemble() {
  const contour_phase::Assembled assembled = contour_phase::assemble();
  contour_phase::mode = contour_phase::INJECT;
  em::val out = em::val::object();
  out.set("walkMs", assembled.walkMs);
  out.set("fallbackMs", assembled.fallbackMs);
  out.set("fallbackLayers", (int)assembled.fallbackLayers.size());
  out.set("unavailable", assembled.unavailable);
  return out;
}

// Two soups in, one soup out, or a typed refusal. The result is copied: the view would die with the vector.
static em::val mesh_boolean(em::val first, em::val second, int operation) {
  const std::vector<float> firstPositions = em::convertJSArrayToNumberVector<float>(first);
  const std::vector<float> secondPositions = em::convertJSArrayToNumberVector<float>(second);
  std::vector<float> positions;
  const std::string error = mesh_boolean_run(firstPositions.data(), firstPositions.size(), secondPositions.data(), secondPositions.size(), operation, positions);
  em::val out = em::val::object();
  if (!error.empty()) { out.set("error", error); return out; }
  out.set("positions", em::val::global("Float32Array").new_(em::val(em::typed_memory_view(positions.size(), positions.data()))));
  return out;
}

static void travel_phase_mode(int mode) {
  if (mode == travel_phase::ON) travel_phase::mode = travel_phase::ON;
  else travel_phase::mode = travel_phase::OFF;
}

EMSCRIPTEN_BINDINGS(slicer) {
  em::function("mesh_boolean", &mesh_boolean);               // Boolean, Cut and negative parts: CGAL corefinement
  em::function("support_phase_mode", &support_phase_mode);         // 0 off, 1 capture, 3 resume (support_phase.h)
  em::function("travel_phase_mode", &travel_phase_mode);           // 0 off, 1 on (travel_phase.h)
  em::function("support_phase_full_volumes", &support_phase_full_volumes);   // tests: a CAPTURE with every volume precalculated
  em::function("voronoi_fast_int_hash", &voronoi_fast_int_hash_value);       // tests: {vertices, hash} of the FastInt builder's diagrams
  em::function("support_phase_request", &support_phase_request);
  em::function("support_phase_inject", &support_phase_inject);
  em::function("contour_phase_mode", &contour_phase_mode);         // 0 off, 1 capture (contour_phase.h)
  em::function("contour_gpu_input", &contour_gpu_input);
  em::function("contour_result_buffer", &contour_result_buffer);
  em::function("contour_assemble", &contour_assemble);
  em::function("contour_mesh", &contour_mesh);
  em::function("contour_origin_buffer", &contour_origin_buffer);
  em::function("contour_open_layers", &contour_open_layers);
  em::function("slice", &slice);
  em::function("slice_sla", &slice_sla);                     // SLA (resin): contours + generated supports, no G-code
  em::function("slice_cnc", &slice_cnc);                     // CNC (milling): 2.5D/3D CAM + safety validation + post-processor

  em::function("set_layer_sink", &set_layer_sink);           // stage 30: register cb(z,idx,gcodeChunk,pathsF32,widthsF32) -> streaming
  em::function("clear_layer_sink", &clear_layer_sink);       //  unregister it (the next slice runs in batch mode)
  em::function("set_thread_limit", +[](int limit) {         // the most threads a slice runs at once, 0 = no limit (thread_limit.h)
    thread_limit::value().store((unsigned)std::max(0, limit)); });
  em::function("heap_size", &heap_size);                     // stage 30: for measuring the WASM heap peak (bytes)
  em::function("sup_progress_ptr", +[]() -> double {         // heap address of the real support progress counter (u32) — for SAB polling under mt
    return (double)treesupport_bridge::progress_addr(); });
  em::function("sup_progress_view", +[]() -> em::val {       // a Uint32Array view of the same counter — .buffer yields the SAB
    return em::val(em::typed_memory_view((size_t)1, (const unsigned int*)(uintptr_t)treesupport_bridge::progress_addr())); });
  em::function("cancel_flag_view", +[]() -> em::val {        // G002: a view of the cancel flag (u32) — the UI writes it directly via SAB
    return em::val(em::typed_memory_view((size_t)1, (const unsigned int*)(uintptr_t)treesupport_bridge::cancel_addr())); });
  em::function("config_option_count", &config_option_count);
  em::function("config_option_default", &config_option_default);
  em::function("cgal_planar_check_count", &arachne_bridge::cgal_planar_check_count); // stage 14: number of real CGAL planarity check calls
  em::function("chain_reorder_kept_length", &fill_bridge::chain_reorder_kept_length); // test: what path reordering keeps (ShortestPath.cpp)
  em::function("selector_prepare", &selector_prepare);       // stage 20: register the mesh on load
  em::function("selector_reprepare", &selector_reprepare);   // re-register after a transform, keeping the paint
  em::function("selector_paint", &selector_paint);           //  paint with the sphere cursor on every drag
  em::function("selector_clear", &selector_clear);
  em::function("selector_facet_count", &selector_facet_count);
  em::function("selector_painted_count", &selector_painted_count);
  em::function("selector_overlay", &selector_overlay);       //  overlay triangles (enforcer=blue / blocker=red)
  em::function("selector_project_counts", &selector_project_counts); // debug: number of projected polygons per z
  // State-addressed twins: 1=ENFORCER(Extruder1), 2=BLOCKER(Extruder2), 3..16=Extruder3..16 — MMU painting.
  em::function("selector_paint_state", &selector_paint_state);
  em::function("selector_import_paint", &selector_import_paint);   //  load a 3mf's paint_color/paint_supports hex
  em::function("selector_export_paint", &selector_export_paint);   //  the reverse: current marks as {facets, hex} for 3mf save
  em::function("selector_erase", &selector_erase);            //  the eraser: writes NONE, no state argument to coerce
  em::function("selector_painted_count_state", &selector_painted_count_state);
  em::function("selector_overlay_state", &selector_overlay_state);
  em::function("selector_project_counts_state", &selector_project_counts_state);
  // The other painting tools upstream offers next to the radius brush (GLGizmoMmuSegmentation's tool_type).
  em::function("selector_paint_shape", &selector_paint_shape);         //  brush with a chosen cursor (0=sphere, 1=circle)
  em::function("selector_seed_fill", &selector_seed_fill);             //  "smart fill": flood the smooth feature under the click
  em::function("selector_seed_fill_erase", &selector_seed_fill_erase);
  em::function("selector_bucket_fill", &selector_bucket_fill);         //  "bucket fill" / with propagate=false, "triangles"
  em::function("selector_bucket_fill_erase", &selector_bucket_fill_erase);
  // Upstream's DoublePointCursor: the capsule between two consecutive stroke samples, so a drag is one continuous
  //  mark rather than a row of balls with gaps between them (GLGizmoPainterBase.cpp:878).
  em::function("selector_paint_stroke", &selector_paint_stroke);
  em::function("selector_erase_stroke", &selector_erase_stroke);
  em::function("selector_erase_shape", &selector_erase_shape);         //  the eraser with a chosen cursor shape
  // Brush-wide modes + the hover preview of a fill.
  em::function("selector_set_overhang_limit", &selector_set_overhang_limit);
  em::function("selector_set_clip_plane", &selector_set_clip_plane);
  em::function("selector_fill_preview", &selector_fill_preview);
  em::function("selector_fill_preview_clear", &selector_fill_preview_clear);
}
