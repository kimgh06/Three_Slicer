#!/usr/bin/env bash
# Build of the browser-only slicing mini kernel (track C)
# Output: ../engine/src/slicer_core.js + slicer_core.wasm  (the wasm is a file beside its glue, see the st link step)
#         ../engine/src/slicer_core.mt.js + slicer_core.mt.wasm  (the threaded kernel ships its wasm as a file,
#         see the mt link step below for why)
#
# Stage 7: the real OrcaSlicer Arachne (WallToolPaths) port is linked in as well.
#  - The kernel's own clipper (global ClipperLib) and the Arachne port's clipper (Slic3r::ClipperLib / ClipperLib_Z) live in
#    different namespaces, so they coexist. Only arachne_bridge.cpp bridges the two worlds.
#  - Requires: brew boost (header-only voronoi) + brew eigen. Stubbed: tbb/boost-log/cereal/SVG/Flow/Config, etc.
set -euo pipefail

# The toolchain and headers default to the macOS Homebrew layout. Elsewhere, put an activated emsdk on PATH and set
#  WASM_DEPS_INCLUDE to a directory holding only boost/, eigen3/ and CGAL/ (6.x): pointing at /usr/include itself would
#  put the host's libc headers ahead of emscripten's sysroot.
if [ -x /opt/homebrew/bin/python3.14 ]; then export EMSDK_PYTHON=/opt/homebrew/bin/python3.14; fi
export PATH="/opt/homebrew/opt/emscripten/bin:$PATH"
DEPS_INCLUDE="${WASM_DEPS_INCLUDE:-/opt/homebrew/include}"
# ccache wrapping: unchanged TUs are reused -> a single-file rebuild goes from minutes to tens of seconds. (brew install ccache)
command -v ccache >/dev/null && export EM_COMPILER_WRAPPER=ccache

cd "$(dirname "$0")"
# Stage 34: copy the deps into third_party/ -> removes the dependency on slicer/ (REPO can be deleted)
AP=arachne_port/libslic3r

# --- Arachne port sources (upstream verbatim + documented minimal edits) ---
#  classic_bridge.cpp is the classic wall generator (a port of PerimeterGenerator::process_classic); it needs the medial
#  axis (MedialAxis.cpp, verbatim) for thin walls and gap fill. MedialAxis calls Voronoi::annotate_inside_outside, which
#  VoronoiOffset.cpp provides from the tree support group (same header, identical in both ports).
ARACHNE_SRC="
  arachne_bridge.cpp
  $AP/Arachne/WallToolPaths.cpp
  $AP/Arachne/SkeletalTrapezoidation.cpp
  $AP/Arachne/SkeletalTrapezoidationGraph.cpp
  $AP/Arachne/utils/ExtrusionLine.cpp
  $AP/Arachne/utils/PolylineStitcher.cpp
  $AP/Arachne/utils/SquareGrid.cpp
  $AP/Arachne/BeadingStrategy/BeadingStrategy.cpp
  $AP/Arachne/BeadingStrategy/BeadingStrategyFactory.cpp
  $AP/Arachne/BeadingStrategy/DistributedBeadingStrategy.cpp
  $AP/Arachne/BeadingStrategy/LimitedBeadingStrategy.cpp
  $AP/Arachne/BeadingStrategy/OuterWallInsetBeadingStrategy.cpp
  $AP/Arachne/BeadingStrategy/RedistributeBeadingStrategy.cpp
  $AP/Arachne/BeadingStrategy/WideningBeadingStrategy.cpp
  $AP/Point.cpp $AP/Line.cpp $AP/Polygon.cpp $AP/Polyline.cpp $AP/MultiPoint.cpp
  $AP/BoundingBox.cpp $AP/ExPolygon.cpp $AP/ClipperUtils.cpp $AP/EdgeGrid.cpp
  $AP/Surface.cpp $AP/ArcFitter.cpp $AP/libslic3r.cpp $AP/Geometry.cpp
  $AP/Geometry/VoronoiUtils.cpp $AP/Geometry/Voronoi.cpp
  $AP/Geometry/VoronoiUtilsCgal.cpp
  classic_bridge.cpp
  arcfit_bridge.cpp
  $AP/Geometry/MedialAxis.cpp

  $AP/clipper.cpp
  third_party/deps_src/clipper/clipper_z.cpp
"
# --- Stage 8: the ported real OrcaSlicer Fill patterns (gyroid TPMS/honeycomb/3dhoneycomb/crosshatch/concentric) ---
C2=third_party/deps_src/clipper2/Clipper2Lib
FILL_SRC="
  fill_bridge.cpp
  $AP/Fill/FillBase.cpp $AP/Fill/FillGyroid.cpp $AP/Fill/FillHoneycomb.cpp
  $AP/Fill/Fill3DHoneycomb.cpp $AP/Fill/FillCrossHatch.cpp $AP/Fill/FillConcentric.cpp
  $AP/Fill/FillRectilinear.cpp $AP/Fill/FillAdaptive.cpp
  $AP/ShortestPath.cpp $AP/ExtrusionEntityCollection.cpp $AP/Circle.cpp $AP/Clipper2Utils.cpp
  $C2/src/clipper.engine.cpp $C2/src/clipper.offset.cpp $C2/src/clipper.rectclip.cpp
"
# --- Stage 8: the ported real PressureEqualizer ---
PE_SRC="pe_bridge.cpp $AP/GCode/PressureEqualizer.cpp $AP/GCodeFormatter_impl.cpp"
# --- Stage 10: the ported GCodeProcessor time estimation algorithm ---
TIME_SRC="gcode_time.cpp"
# --- Stage 12: merge the real config subsystem (Config.cpp + PrintConfig.cpp) into the main build ---
#  Only config_bridge.cpp sits on the kernel <-> real PrintConfig boundary (same isolation as arachne_bridge). The config sources pull
#  the real headers from their own directory via "" relative includes, while Arachne/Fill/PE keep using the stub PrintConfig.hpp
#  (the enums are verbatim identical -> ODR-safe). No main TU includes boost/thread, so the empty boost/thread stubs under config/stubs
#  affect PrintConfig.cpp only.
CP=arachne_port/config/libslic3r
# PrintConfig.cpp is compiled from a generated copy with its UI-only strings removed (arachne_port/config/strip_ui_strings.pl:
#  tooltip/label/sidetext/category/full_label and enum_labels; measured -236 KB raw, -45 KB brotli on the st kernel). The
#  upstream file stays verbatim; the copy gets -iquote $CP so its "" includes resolve as they do from its own directory.
GEN=/tmp/ws_obj/gen; mkdir -p $GEN
perl arachne_port/config/strip_ui_strings.pl < $CP/PrintConfig.cpp > $GEN/PrintConfig.cpp
CONFIG_GEN_SRC="$GEN/PrintConfig.cpp"
CONFIG_SRC="config_bridge.cpp $CP/Config.cpp $CONFIG_GEN_SRC $CP/MaterialType.cpp"
CONFIG_INC="-Iarachne_port/config/stubs"
# --- Stage 12 item 2: link the real WipeTower into the main build (wipe_tower_real). WipeTower.cpp uses the
#  GCodeProcessor stub in its own directory (-> real PrintConfig) and the TriangleMesh/Triangulation stubs in wipetower/inc.
#  role_to_string/localesutils_wasm are single-function/unity wrappers (avoiding the whole TU's Flow/PCH dependency). Arachne/Fill/PE
#  still use the stub PrintConfig — wipetower/inc only shadows libslic3r/TriangleMesh (prefix) and Triangulation, and no compiled TU in
#  the main build includes them (measured). Circle/ArcFitter/geometry are already linked.
WT=arachne_port/wipetower
WIPETOWER_SRC="$WT/GCode/WipeTower.cpp $WT/role_to_string.cpp $WT/localesutils_wasm.cpp"
CONFIG_INC="$CONFIG_INC -Iarachne_port/wipetower/inc"
# --- Stage 13: the real ported GCodeProcessor itself (time_engine=full). gcodeproc_bridge.cpp is the kernel <-> GCodeProcessor
#  boundary. GCodeProcessor.cpp uses the Print stub in gcodeproc/inc (2 symbols) and the boost::nowide/filesystem stubs in gcodeproc/stubs,
#  with PrintConfig going forwarder -> real. GCodeReader/MultiNozzleUtils/ArcWelder/Elegoo are ported and string_to_role is extracted as a
#  single function. ProjectTask uses a FilamentInfo stub. No pre-existing TU in the main build includes these stubs (measured).
GP=arachne_port/gcodeproc
GCODEPROC_SRC="gcodeproc_bridge.cpp $GP/GCode/GCodeProcessor.cpp $GP/GCode/ElegooGCodeProcessorHelper.cpp $GP/extrusion_role_helper.cpp $AP/GCodeReader.cpp $AP/MultiNozzleUtils.cpp $AP/Geometry/ArcWelder.cpp"
CONFIG_INC="$CONFIG_INC -Iarachne_port/gcodeproc/inc -Iarachne_port/gcodeproc/stubs"
# Includes for the Arachne/Fill ports (no effect on kernel sources — the kernel only includes arachne_bridge.h/fill_bridge.h)
# Stage 14: the real CGAL planarity check (VoronoiUtilsCgal). cgal_stubs overrides boost's wasm.hpp (dropping BOOST_NO_FENV_H
#  -> Boost.Multiprecision interval c99 rounding). CGAL 6.x is header-only (brew), with no GMP/MPFR linkage.
# --- Stage 18: integrate the real organic TreeSupport into the main build (treesupport_bridge, option (a) approved) ---
#  Stage-17 ODR findings: the shared-symbol approach already achieved an ODR-clean link and 120 green, and the only runtime wall was the
#  main build's FillBase factory STAGE-8 trim (new_from_type -> nullptr for ipSupportBase/ipRectilinear). Stage 18 restores that trim
#  additively (the STAGE-18 UNTRIM in FillBase.cpp above + adding FillRectilinear.cpp to FILL_SRC; a byte-diff of 0 against golden proves
#  the default path is unaffected), so the tree path also gets the real fillers. Only tree-specific sources are compiled in isolation into
#  separate relocatable objects (port headers resolved via file-relative includes) before joining the main link. Shared sources (Point/Polygon/
#  PrintConfig/Arachne/Fill*/Geometry/Voronoi/clipper, …) are not recompiled (header ABI verified identical; FillRectilinear/SupportBase are now
#  provided by the main build). The 2 conflicting symbols (ExtrusionEntity::role_to_string/string_to_role) are guarded with
#  -DTS_BRIDGE_EXCLUDE_ROLE_FNS (the main build provides role_to_string.cpp + extrusion_role_helper.cpp). The kernel <-> bridge boundary uses plain types only. -DNDEBUG applies to the tree group only.
TS=treesupport_port; TL=$TS/libslic3r
# Issue 63: PlaceholderParser.cpp (upstream verbatim), the two UTF-8 helpers it calls (utils_utf8.cpp) and the custom G-code
#  bridge live in this group because it is the one with the real Flow (Flow::extrusion_width, which the parser calls for
#  *_line_width variables). custom_gcode.cpp in MAIN_SRC is the kernel side.
# The G-code text side of the group — template expansion and the cooling filter — runs once per slice, not per layer
#  loop, so it is compiled at -Os (cold_flags below); the geometry stays at -O2.
COLD_TS_SRC="$TL/PlaceholderParser.cpp $TL/utils_utf8.cpp $TL/custom_gcode_bridge_impl.cpp $TL/settings_json_impl.cpp $TL/GCode/CoolingBuffer.cpp $TL/cooling_bridge_impl.cpp"
TS_UNIQUE_SRC="
  $TL/treesupport_bridge_impl.cpp $TL/selector_bridge_impl.cpp $TL/TriangleSelector.cpp
  $TL/MultiMaterialSegmentation.cpp
  $TL/Support/SupportCommon.cpp $TL/Support/TreeModelVolumes.cpp $TL/Support/TreeSupport3D.cpp $TL/Support/TreeSupport.cpp
  $TL/Support/SupportMaterial.cpp $TL/layerregion_flow_impl.cpp
  $TL/Flow.cpp $TL/Layer.cpp $TL/MutablePolygon.cpp $TL/BuildVolume.cpp $TL/SurfaceCollection.cpp
  $TL/TriangleMesh.cpp $TL/TriangleMeshSlicer.cpp
  $TL/Fill/FillLightning.cpp $TL/MinimumSpanningTree.cpp $TL/ExtrusionEntity.cpp
  $TL/Geometry/ConvexHull.cpp $TL/Geometry/Circle.cpp
  $TL/Geometry/VoronoiOffset.cpp $TL/ExPolygonsIndex.cpp
  $TL/Fill/Lightning/DistanceField.cpp $TL/Fill/Lightning/Generator.cpp $TL/Fill/Lightning/Layer.cpp $TL/Fill/Lightning/TreeNode.cpp
  $COLD_TS_SRC
"
TS_INC="-Iarachne_port/cgal_stubs -I$TS -I$TL -I$TL/Support -Ithird_party/deps_src -Ithird_party/deps_src/libnest2d/include -Ithird_party/deps_src/libigl -Ithird_party/deps_src/clipper2/Clipper2Lib/include -I$DEPS_INCLUDE/eigen3 -I$DEPS_INCLUDE"
# ---- Parallel compile helper: compile one .o per source, as many at a time as there are cores (previously: a single em++ call = sequential compilation) ----
#  ccache (EM_COMPILER_WRAPPER) handles caching including header dependencies, so everything is invoked every time with no mtime-based incremental logic
#  — unchanged TUs hit the cache in ~0.1s. The link passes the .o files in source order to stay deterministic (golden).
NCPU=$(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || echo 8)
# Native wasm exception handling on every C++ TU and link. Without it emscripten aborts the module on any `throw` and drops
#  every `catch`, so an upstream error reported by exception (PlaceholderParser on a malformed custom G-code, measured:
#  "Aborted(undefined)" instead of "Parsing error at line 88: Not a variable name") reached the viewer as a dead worker.
#  C sources (nlopt, libtess) have no exceptions, but libtess uses setjmp/longjmp, and with wasm exceptions every object has
#  to use the same (wasm) longjmp, or the link fails on emscripten_longjmp (measured). So C gets C_LONGJMP_FLAGS.
EXCEPTION_FLAGS="-fwasm-exceptions"
C_LONGJMP_FLAGS="-sSUPPORT_LONGJMP=wasm"
pcompile() {  # $1=objdir  $2=compile flags (string)  rest=source list
  local objdir="$1" flags="$2"; shift 2
  mkdir -p "$objdir"
  printf '%s\n' "$@" | OBJDIR="$objdir" CFLAGS="$flags" xargs -P "$NCPU" -I SRC bash -c '
    em++ $CFLAGS -c "SRC" -o "$OBJDIR/$(printf "%s" "SRC" | tr "/" "_").o"'
}
objs() {  # $1=objdir  rest=source list -> prints .o paths in source order
  local objdir="$1"; shift; local s
  for s in "$@"; do printf '%s/%s.o ' "$objdir" "$(printf '%s' "$s" | tr '/' '_')"; done
}

# Size: the TUs that run once per slice (the config subsystem, GCodeProcessor, WipeTower, PressureEqualizer, the
#  PlaceholderParser group) are compiled at -Os, the per-layer geometry at -O2. No floating-point flag changes between
#  the two, so the output is byte-identical (golden + the wide dump cmp'd); measured -355 KB raw, -49 KB brotli (st).
cold_flags() { printf '%s' "${1/-O2/-Os}"; }
without() {  # $1=list  $2=list to leave out -> the first list minus the second, order kept
  printf '%s\n' $1 | grep -vxF -f <(printf '%s\n' $2)
}
compile_ts() {  # $1=objdir  $2=extra flags
  pcompile "$1" "$2 $TS_CFLAGS" $(without "$TS_UNIQUE_SRC" "$COLD_TS_SRC")
  pcompile "$1" "$2 $(cold_flags "$TS_CFLAGS")" $COLD_TS_SRC
}
TS_GROUP_OBJ=/tmp/ts_group.o
TS_CFLAGS="-O2 $EXCEPTION_FLAGS -std=c++17 -DNDEBUG -DTS_BRIDGE_EXCLUDE_ROLE_FNS -DCGAL_DISABLE_ROUNDING_MATH_CHECK -DCGAL_DISABLE_GMP=1 $TS_INC"
echo "compiling treesupport group (isolated, parallel x$NCPU) -> $TS_GROUP_OBJ"
compile_ts /tmp/ws_obj/ts_st ""
em++ -O2 $EXCEPTION_FLAGS -r $(objs /tmp/ws_obj/ts_st $TS_UNIQUE_SRC) -o $TS_GROUP_OBJ

# ---- SLA support chain (PrusaSlicer port, its own include universe — see slasupport_port/PORT_NOTES.md) ----
#  Prusa-generation headers (slasupport_port) and Prusa's own libigl (untemplated igl::Hit) win the include
#  order; everything they do not carry falls through to the Orca-generation treesupport core (TriangleMesh,
#  Execution, admesh). The bridge TU is the only file both universes may name — its header is plain std types.
SLA_SRC="slasupport_bridge_validate.cpp slasupport_slicer_fallback.cpp slasupport_bridge.cpp slasupport_port/libslic3r/AABBMesh.cpp slasupport_port/libslic3r/MeshNormals.cpp slasupport_port/libslic3r/SLA/SpatIndex.cpp slasupport_port/libslic3r/SLA/Clustering.cpp slasupport_port/libslic3r/SLA/SupportTreeMesher.cpp slasupport_port/libslic3r/SLA/SupportTreeBuilder.cpp slasupport_port/libslic3r/SLA/DefaultSupportTree.cpp slasupport_port/libslic3r/SLA/SupportIslands/EvaluateNeighbor.cpp slasupport_port/libslic3r/SLA/SupportIslands/ExpandNeighbor.cpp slasupport_port/libslic3r/SLA/SupportIslands/LineUtils.cpp slasupport_port/libslic3r/SLA/SupportIslands/ParabolaUtils.cpp slasupport_port/libslic3r/SLA/SupportIslands/PointUtils.cpp slasupport_port/libslic3r/SLA/SupportIslands/PolygonUtils.cpp slasupport_port/libslic3r/SLA/SupportIslands/PostProcessNeighbor.cpp slasupport_port/libslic3r/SLA/SupportIslands/PostProcessNeighbors.cpp slasupport_port/libslic3r/SLA/SupportIslands/SampleConfigFactory.cpp slasupport_port/libslic3r/SLA/SupportIslands/SupportIslandPoint.cpp slasupport_port/libslic3r/SLA/SupportIslands/UniformSupportIsland.cpp slasupport_port/libslic3r/SLA/SupportIslands/VoronoiDiagramCGAL.cpp slasupport_port/libslic3r/SLA/SupportIslands/VoronoiGraphUtils.cpp slasupport_port/libslic3r/SLA/SupportPointGenerator.cpp slasupport_port/libslic3r/Tesselate.cpp slasupport_port/libslic3r/SLA/ConcaveHull.cpp slasupport_port/libslic3r/SLA/Pad.cpp"
SLA_INC="-Islasupport_port -Islasupport_port/libslic3r -Islasupport_port/libslic3r/SLA -Ithird_party/deps_src/libigl_prusa $TS_INC -Ithird_party/deps_src/libigl -Ithird_party/deps_src/glu-libtess/include -Ithird_party/deps_src/nlopt/api"
# CGAL (brew headers, header-only use): the SupportIslands Voronoi/Delaunay sampling includes real CGAL —
#  the arachne cgal_stubs dir carries no CGAL headers, so <CGAL/...> falls through to /opt/homebrew/include.
#  CGAL_DISABLE_GMP is REQUIRED everywhere CGAL is compiled: CGAL 6 auto-detects brew's gmp.h via
#  __has_include and its exact number types then reference __gmpn_* symbols no wasm library provides —
#  disabling it selects the header-only boost::multiprecision backend instead (exact either way).
SLA_CFLAGS="-O2 $EXCEPTION_FLAGS -std=c++17 -DNDEBUG -DCGAL_DISABLE_ROUNDING_MATH_CHECK -DCGAL_DISABLE_GMP=1 $SLA_INC"
SLA_GROUP_OBJ=/tmp/sla_group.o
# NLopt 2.5.0 (the exact version PrusaSlicer's deps pin, SHA-verified) — the REAL optimizer behind
#  Optimize/NLoptOptimizer.hpp (ESCH pose/route searches). C sources; only the algorithms the port selects (ESCH,
#  SBPLX, NELDERMEAD, COBYLA, MLSL) plus the api/util files, with nlopt_unused_algorithms.c answering for the rest —
#  nlopt_optimize()'s switch names every algorithm, so wasm-ld could not drop them (measured -187 KB raw, -60 KB
#  brotli). Config is hand-written (nlopt_config.h); NLOPT_INC keeps the left-out headers for the stub.
NL=third_party/deps_src/nlopt
NLOPT_SRC="$NL/algs/mlsl/mlsl.c $NL/algs/cobyla/cobyla.c $NL/algs/neldermead/nldrmd.c $NL/algs/neldermead/sbplx.c $NL/algs/esch/esch.c
  nlopt_unused_algorithms.c
  $NL/api/general.c $NL/api/options.c $NL/api/optimize.c $NL/api/deprecated.c
  $NL/util/mt19937ar.c $NL/util/sobolseq.c $NL/util/timer.c $NL/util/stop.c $NL/util/redblack.c $NL/util/qsort_r.c $NL/util/rescale.c"
NLOPT_INC="-I$NL -I$NL/api -I$NL/util -I$NL/algs/direct -I$NL/algs/cdirect -I$NL/algs/praxis -I$NL/algs/luksan -I$NL/algs/crs -I$NL/algs/mlsl -I$NL/algs/mma -I$NL/algs/cobyla -I$NL/algs/newuoa -I$NL/algs/neldermead -I$NL/algs/auglag -I$NL/algs/bobyqa -I$NL/algs/isres -I$NL/algs/slsqp -I$NL/algs/esch"
NLOPT_CFLAGS="-O2 $C_LONGJMP_FLAGS -DNDEBUG $NLOPT_INC"
nlopt_objs() {  # $1=objdir $2=extra flags — compile (cached) and print the .o list in source order
  local objdir="$1" flags="$2"; mkdir -p "$objdir"
  printf '%s\n' $NLOPT_SRC | OBJDIR="$objdir" CFLAGS="$NLOPT_CFLAGS $flags" xargs -P "$NCPU" -I SRC bash -c '
    emcc $CFLAGS -c "SRC" -o "$OBJDIR/$(printf "%s" "SRC" | tr "/" "_").o"'
  objs "$objdir" $NLOPT_SRC
}

# glu-libtess (SGI tessellator, C with extern "C" linkage — must compile as C, hence emcc not em++).
#  Backend of Prusa's Tesselate.cpp, which triangulates the pad's top/bottom sheets. Source list is upstream's
#  own CMake list; -include limits.h because priorityq-heap.c uses LONG_MAX without including it.
LT=third_party/deps_src/glu-libtess/src
LIBTESS_SRC="$LT/dict.c $LT/geom.c $LT/memalloc.c $LT/mesh.c $LT/normal.c $LT/priorityq.c $LT/render.c $LT/sweep.c $LT/tess.c $LT/tessmono.c"
LIBTESS_CFLAGS="-O2 $C_LONGJMP_FLAGS -DNDEBUG -include limits.h -Ithird_party/deps_src/glu-libtess/include -I$LT"
libtess_objs() {  # $1=objdir — compile (cached like everything else) and print the .o list in source order
  local objdir="$1" flags="$2"; mkdir -p "$objdir"
  printf '%s\n' $LIBTESS_SRC | OBJDIR="$objdir" CFLAGS="$flags" xargs -P "$NCPU" -I SRC bash -c '
    emcc $CFLAGS -c "SRC" -o "$OBJDIR/$(printf "%s" "SRC" | tr "/" "_").o"'
  objs "$objdir" $LIBTESS_SRC
}
echo "compiling glu-libtess (C, parallel x$NCPU)"
LIBTESS_OBJ_ST=$(libtess_objs /tmp/ws_obj/libtess_st "$LIBTESS_CFLAGS")
echo "compiling nlopt 2.5.0 (C, parallel x$NCPU)"
NLOPT_OBJ_ST=$(nlopt_objs /tmp/ws_obj/nlopt_st "")

echo "compiling SLA support chain (isolated, parallel x$NCPU) -> $SLA_GROUP_OBJ"
pcompile /tmp/ws_obj/sla_st "$SLA_CFLAGS" $SLA_SRC
em++ -O2 $EXCEPTION_FLAGS -r $(objs /tmp/ws_obj/sla_st $SLA_SRC) $LIBTESS_OBJ_ST $NLOPT_OBJ_ST -o $SLA_GROUP_OBJ

ARACHNE_INC="-Iarachne_port/cgal_stubs $CONFIG_INC -Iarachne_port/stubs -Iarachne_port -I$AP -Ithird_party/deps_src -I$C2/include -I$DEPS_INCLUDE/eigen3 -I$DEPS_INCLUDE"

# Speed flags, measured (2026-07-29, big_cyl arachne+support): -O3 -msimd128 gives 5183ms vs -O2 5149ms —
#  a 0.7% (noise-level) gain for +9% size (3.43 -> 3.74MB), so -O2 stays. -flto hits a wasm-ld SIGSEGV (conflict with -r partial linking).
#  -ffast-math is forbidden (breaks golden byte-identity). The bottleneck is scalar integer polygon math — the real lever is threading.
# params/stl_parse/geom_helpers/emit/slice_mm/stream_sink/emit_layer/bindings were split out of slicer_core.cpp (pure code
#  move). The link takes the .o files in source-list order (determinism -> golden), so they are listed immediately after
#  slicer_core.cpp, in the same order their sections had inside it: Parameters -> STL parser -> Stage 5 helpers ->
#  toolpath emit helpers -> multi-material slice -> layer sink/PE strip -> PASS2 emission body -> embind block.
#  Wave 2 did the same to slice() itself: stage cache -> model prep/PASS1 -> PASS1.5 surfaces -> PASS1.6 support ->
#  preamble -> raft -> PASS2 precompute -> finish stats, leaving slice() as the orchestrator. Same rule — listed in
#  the order their code had inside slicer_core.cpp.
#  (clip_util.h / slice_planes.h / gcode_writer.h / layer_data.h / slice_api.h / slice_ctx.h are header-only.)
MAIN_SRC="mesh_boolean.cpp seam_paint.cpp contour_phase.cpp support_phase.cpp travel_phase.cpp slicer_core.cpp custom_gcode.cpp slice_sla.cpp slice_cnc.cpp params.cpp stl_parse.cpp geom_helpers.cpp emit.cpp slice_mm.cpp stream_sink.cpp emit_layer.cpp stage_cache.cpp pass1.cpp surfaces.cpp support.cpp preamble.cpp raft.cpp pass2.cpp finish.cpp bindings.cpp voronoi_fast_int_hash.cpp clipper.cpp $ARACHNE_SRC $FILL_SRC $PE_SRC $TIME_SRC $CONFIG_SRC $WIPETOWER_SRC $GCODEPROC_SRC"
# -DNDEBUG: turns off assert() exactly like an upstream OrcaSlicer release build (CMAKE_BUILD_TYPE=Release).
#  Without it, asserts upstream treats as "debug-only invariants" kill the worker in a shipped build — e.g. meshes with unwelded vertices and
#  sliver triangles, such as OCCT tessellations (STEP import), hit Voronoi.cpp:334 (*inside* the recovery routine),
#  VoronoiUtils.cpp:322 and FillBase.cpp:1407 (zero-length closed edge). Upstream has recovery paths for all of them, so they
#  slice fine in release. The tree support group (TS_CFLAGS) already had -DNDEBUG.
# -DCGAL_ALWAYS_ROUND_TO_NEAREST: wasm cannot switch the FPU rounding mode, so CGAL's interval filter (VoronoiUtilsCgal.cpp, the Arachne
#  Voronoi planarity check) widens each bound with nextafter instead. Only the main group compiles CGAL interval code (llvm-nm: no IA_up /
#  Interval_nt symbol in ts_group.o or sla_group.o), so the define is scoped here. Measured st, 774k facets, arachne: 48.8s -> 34.7s, G-code byte-identical.
# DYNAMIC_EXECUTION=0 on both links: embind otherwise builds its invokers with new Function(), which a page whose CSP has
#  no 'unsafe-eval' refuses — the browser extension's pages (script-src 'self' 'wasm-unsafe-eval') failed to load either
#  kernel, and the slice hung with no error. The kernel's output is unchanged (golden cmp).
CAM_INC="-I/opt/homebrew/include -Icam_port/geo -Icam_port/common -Icam_port/cutters -Icam_port/dropcutter -Icam_port/algo"
CAM_SRC="cam_port/geo/point.cpp cam_port/geo/ccpoint.cpp cam_port/geo/clpoint.cpp cam_port/geo/triangle.cpp cam_port/geo/stlsurf.cpp cam_port/geo/bbox.cpp cam_port/common/numeric.cpp cam_port/cutters/millingcutter.cpp cam_port/cutters/cylcutter.cpp cam_port/cutters/ballcutter.cpp cam_port/cutters/bullcutter.cpp cam_port/cutters/conecutter.cpp cam_port/cutters/compositecutter.cpp cam_port/cutters/ellipse.cpp cam_port/cutters/ellipseposition.cpp cam_port/dropcutter/batchdropcutter.cpp cam_port/algo/fiber.cpp cam_port/algo/interval.cpp cam_port/algo/batchpushcutter.cpp cam_port/algo/weave.cpp cam_port/algo/simple_weave.cpp cam_port/algo/smart_weave.cpp cam_port/algo/waterline.cpp"
CAM_CFLAGS="-Os $EXCEPTION_FLAGS -std=c++17 -DNDEBUG $CAM_INC"
CAM_GROUP_OBJ=/tmp/cam_group.o
echo "compiling OpenCAMLib cam_port (st, parallel x$NCPU) -> $CAM_GROUP_OBJ"
pcompile /tmp/ws_obj/cam_st "$CAM_CFLAGS" $CAM_SRC
em++ -Os $EXCEPTION_FLAGS -r $(objs /tmp/ws_obj/cam_st $CAM_SRC) -o $CAM_GROUP_OBJ

MAIN_CFLAGS="-O2 $EXCEPTION_FLAGS --bind -std=c++17 -DNDEBUG -DCGAL_DISABLE_ROUNDING_MATH_CHECK -DCGAL_DISABLE_GMP=1 -DCGAL_ALWAYS_ROUND_TO_NEAREST $ARACHNE_INC $CAM_INC"
COLD_MAIN_SRC="slice_cnc.cpp $PE_SRC $CONFIG_SRC $WIPETOWER_SRC $GCODEPROC_SRC"
compile_main() {  # $1=objdir  $2=extra flags — one objdir, so the link keeps MAIN_SRC's order
  pcompile "$1" "$2 $MAIN_CFLAGS" $(without "$MAIN_SRC" "$COLD_MAIN_SRC")
  pcompile "$1" "$2 $(cold_flags "$MAIN_CFLAGS")" $(without "$COLD_MAIN_SRC" "$CONFIG_GEN_SRC")
  pcompile "$1" "$2 $(cold_flags "$MAIN_CFLAGS") -iquote $CP" $CONFIG_GEN_SRC
}
# No SINGLE_FILE: inlined, the wasm made the glue a 7.2MB script, and Firefox's add-on validator (addons-linter) refuses
#  any JS file over 5MB ("File is too large to parse"), so the browser extension could not be submitted to AMO.
#  The glue reaches the wasm through new URL("slicer_core.wasm", import.meta.url), as the mt glue does.
echo "compiling main sources (st, parallel x$NCPU)"
compile_main /tmp/ws_obj/st ""
em++ -O2 $EXCEPTION_FLAGS --bind -std=c++17 \
  -s MODULARIZE=1 \
  -s EXPORT_ES6=1 \
  -s ALLOW_MEMORY_GROWTH=1 \
  -s MAXIMUM_MEMORY=4GB \
  -s STACK_SIZE=2MB \
  -s EXPORT_NAME=createSlicer \
  -s ENVIRONMENT=web,worker,node \
  -s DYNAMIC_EXECUTION=0 \
  -o ../engine/src/slicer_core.js \
  $(objs /tmp/ws_obj/st $MAIN_SRC) $TS_GROUP_OBJ $SLA_GROUP_OBJ $CAM_GROUP_OBJ

# webpack compatibility: webpack tries to statically resolve the dynamic import("node:module") inside the ENVIRONMENT_IS_NODE guard
# and fails (node: scheme) -> excluded with a webpackIgnore magic comment. Runtime behavior is unchanged (no effect on Vite/Node).
# The pattern leaves out the `await`: emscripten writes `await import(...)` or `await(import(...))` depending on its version
#  (measured: the glue of the 0.4.4 kernel had the second, the old pattern matched nothing and a Next build failed).
sed -i.orig 's|import("node:module")|import(/* webpackIgnore: true */ "node:module")|' ../engine/src/slicer_core.js && rm ../engine/src/slicer_core.js.orig

echo "built -> ../engine/src/slicer_core.js + slicer_core.wasm"
ls -la ../engine/src/slicer_core.js ../engine/src/slicer_core.wasm

# ---- Multithreaded (mt) build: PASS 1 layers in parallel (__EMSCRIPTEN_PTHREADS__) ----
#  A separate artifact — the default (st) stays zero-config, while mt needs COOP/COEP (crossOriginIsolated) in the browser.
#  emscripten warns about the ALLOW_MEMORY_GROWTH + pthreads combination, but it is functionally valid (judged by measurement).
#  No SINGLE_FILE here: every pthread worker is started from the glue itself (new Worker(new URL("slicer_core.mt.js",
#  import.meta.url))) and parses all of it, while it takes the compiled module from the main thread and never reads the
#  inlined bytes. Inlined, that was a 6.3MB string literal in each of ~16 isolates per kernel, ~60MB of V8 heap each,
#  and Chrome puts every isolate of a renderer in one 4GB pointer-compression cage: three slicing workers filled it and
#  the tab died with "V8 javascript OOM" (haaland.3mf, 6 plates, 4 of 6 runs; renderer RSS only 4.5-5.2GB at the time).
#  With the wasm as a file the glue is ~106KB, a pthread isolate ~1MB, and three to five workers peaked at 1.3-1.8GB.
echo "compiling treesupport group (mt, parallel x$NCPU) -> /tmp/ts_group_mt.o"
compile_ts /tmp/ws_obj/ts_mt "-pthread"
em++ -O2 $EXCEPTION_FLAGS -pthread -r $(objs /tmp/ws_obj/ts_mt $TS_UNIQUE_SRC) -o /tmp/ts_group_mt.o

echo "compiling glu-libtess (mt, parallel x$NCPU)"
LIBTESS_OBJ_MT=$(libtess_objs /tmp/ws_obj/libtess_mt "-pthread $LIBTESS_CFLAGS")
echo "compiling nlopt (mt, parallel x$NCPU)"
NLOPT_OBJ_MT=$(nlopt_objs /tmp/ws_obj/nlopt_mt "-pthread")

echo "compiling SLA support chain (mt, parallel x$NCPU) -> /tmp/sla_group_mt.o"
pcompile /tmp/ws_obj/sla_mt "-pthread $SLA_CFLAGS" $SLA_SRC
em++ -O2 $EXCEPTION_FLAGS -pthread -r $(objs /tmp/ws_obj/sla_mt $SLA_SRC) $LIBTESS_OBJ_MT $NLOPT_OBJ_MT -o /tmp/sla_group_mt.o

echo "compiling OpenCAMLib cam_port (mt, parallel x$NCPU) -> /tmp/cam_group_mt.o"
pcompile /tmp/ws_obj/cam_mt "-pthread $CAM_CFLAGS" $CAM_SRC
em++ -O2 $EXCEPTION_FLAGS -pthread -r $(objs /tmp/ws_obj/cam_mt $CAM_SRC) -o /tmp/cam_group_mt.o

echo "compiling main sources (mt, parallel x$NCPU)"
compile_main /tmp/ws_obj/mt "-pthread"
em++ -O2 $EXCEPTION_FLAGS -pthread --bind -std=c++17 \
  -s MODULARIZE=1 \
  -s EXPORT_ES6=1 \
  -s ALLOW_MEMORY_GROWTH=1 \
  -s MAXIMUM_MEMORY=4GB \
  -s STACK_SIZE=2MB \
  -s DEFAULT_PTHREAD_STACK_SIZE=2MB \
  -s MALLOC=mimalloc \
  -s PTHREAD_POOL_SIZE='(typeof navigator!=="undefined"&&navigator.hardwareConcurrency)||4' \
  -s PTHREAD_POOL_SIZE_STRICT=2 \
  -s EXPORT_NAME=createSlicer \
  -s ENVIRONMENT=web,worker,node \
  -s DYNAMIC_EXECUTION=0 \
  -o ../engine/src/slicer_core.mt.js \
  $(objs /tmp/ws_obj/mt $MAIN_SRC) /tmp/ts_group_mt.o /tmp/sla_group_mt.o /tmp/cam_group_mt.o

sed -i.orig 's|import("node:module")|import(/* webpackIgnore: true */ "node:module")|' ../engine/src/slicer_core.mt.js
# The same case applies to the pthread bootstrap in the mt glue: the dynamic import("node:worker_threads") inside the Node guard
sed -i.orig 's|import("node:worker_threads")|import(/* webpackIgnore: true */ "node:worker_threads")|' ../engine/src/slicer_core.mt.js && rm ../engine/src/slicer_core.mt.js.orig

echo "built -> ../engine/src/slicer_core.mt.js + slicer_core.mt.wasm"
ls -la ../engine/src/slicer_core.mt.js ../engine/src/slicer_core.mt.wasm

# The worker shows the kernel download as a percentage (slicer.worker.js fetchKernel). A CDN that compresses on the fly
#  sends no Content-Length, so the total comes from here; test_mt_glue.mjs fails when it no longer matches the files.
printf '// Generated by packages/wasm-core/build.sh: the size of each kernel wasm, the total of its download progress.\nexport const KERNEL_WASM_BYTES = { "slicer_core.wasm": %s, "slicer_core.mt.wasm": %s }\n' \
  "$(wc -c < ../engine/src/slicer_core.wasm | tr -d ' ')" "$(wc -c < ../engine/src/slicer_core.mt.wasm | tr -d ' ')" > ../engine/src/kernel_wasm_bytes.js
