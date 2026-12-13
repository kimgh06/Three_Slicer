// slice_ctx.h — the shared slice() phase context and the phase-function declarations.
//  Wave 2 of the slicer_core.cpp split: slice() became an orchestrator and each phase moved into its own
//  translation unit. SliceContext carries exactly the slice()-scope state the phases used to capture by reference,
//  so every moved body is verbatim — each phase function opens with alias declarations that rebind the same names.
#pragma once
#include "fill_bridge.h"
#include "emit_layer.h"
#include "gcode_time.h"
#include "gcode_writer.h"
#include "gcodeproc_bridge.h"
#include "geom_helpers.h"
#include "layer_data.h"
#include "params.h"
#include "stl_parse.h"

#include <emscripten/val.h>
#include <functional>
#include <string>
#include <vector>

namespace em = emscripten;

// One layer's sparse infill split produced by combine_infill_layers (upstream PrintObject::combine_infill).
//  uncombinedSparse prints at this layer's own thickness; combinedSparse prints at combinedThickness across
//  combinedLayers layers (non-empty only on the uppermost layer of a combined group).
struct CombinedInfillLayer {
  Paths uncombinedSparse;
  Paths combinedSparse;
  double combinedThickness = 0.0;
  int combinedLayers = 1;
};

// The slice()-scope state shared by the phases. Pointers (not references) so slice() can fill it field by
// field, in the order the values become available — raftLayerCount/zShift/ironOn are only known after the raft phase.
struct SliceContext {
  const Params* params = nullptr;
  std::vector<Triangle>* triangles = nullptr;
  std::vector<LayerData>* layers = nullptr;
  double* treeZMaxResidual = nullptr;   // support_run writes slice()'s own diagnostics locals
  int*    treeSupportLayers = nullptr;
  std::function<bool()> isCanceled;         // G002 cancel poll
  std::function<void(int,int)> report;      // worker progress callback
  int layerCount = 0, total = 0, raftLayerCount = 0;
  double height = 0, lineWidth = 0, centerX = 0, centerY = 0;
  double sparse_spacing = 0, solid_spacing = 0, support_spacing = 0;
  double zShift = 0;
  bool ironOn = false;
  // Upstream's cooling filter runs on the layers (cooling_bridge.h): it then owns the layer-time slowdown and the
  //  fan, and the kernel's own approximations of both stand down.
  bool cooling = false;
  // The per-layer regions the writer checks (EmitPrecompute overhangArea / internalArea): the overhang fan's overlap
  //  threshold (cooling_bridge Markers, -1 = off) and whether reduce_infill_retraction applies.
  double overhangOverlap = -1.0;
  bool reduceInfillRetraction = false;
  // Populated by combine_infill_prepare() before PASS2 when params->infill_combination is enabled; empty otherwise.
  std::vector<CombinedInfillLayer> combinedInfill;
};

// The per-layer flush callback (batch push / streamed sink) that raft emission borrows from slice().
using LayerFlushCallback = std::function<void(double, int, std::vector<float>&, std::vector<float>&)>;

// ---- Model preparation + PASS 1 -> pass1.cpp -----------------------------------
struct ModelPrep { double centerX, centerY, height; bool over_bed; };
ModelPrep prepare_model(std::vector<Triangle>& triangles, const Params& params, bool reuseGeometry);
bool pass1_run(SliceContext& context);              // false = canceled (G002)

// ---- PASS 1.5 surface detection -> surfaces.cpp --------------------------------
void surfaces_run(SliceContext& context);

// ---- PASS 1.6 support -> support.cpp ------------------------------------------
void support_run(SliceContext& context);

// ---- Preamble -> preamble.cpp -------------------------------------------------
struct EmitFlags { bool realPE, ironOn, scarfOn; int seamMode; };
struct CustomStart;
// `start` is the expanded custom start block (custom_gcode.h), or null for the raw path.
EmitFlags gcode_writer_setup_preamble(GcodeWriter& writer, const Params& params, int treeSupportLayers, double treeZMaxResidual, const CustomStart* start = nullptr);
// The temperatures of the first layer (the host's _initial_layer values, else the print's own) and the switch to
//  the print's own at the second printed layer (preamble.cpp).
// The writer's machine state from the profile (flavor, E mode, firmware retraction, z_offset), and the modes block
//  the G-code switches to after the start G-code (preamble.cpp). Shared by the single- and multi-material paths.
void gcode_writer_setup_machine(GcodeWriter& writer, const Params& params);
void gcode_writer_write_modes(GcodeWriter& writer, const Params& params, bool is_bbl);
double first_layer_bed(const Params& params);
double first_layer_nozzle(const Params& params, int tool);
std::string second_layer_temperatures(const Params& params, const std::vector<int>& tools, bool multiple_extruders, int bed_set);
void setup_time_limits(const Params& params, gcode_time::Limits& timeLimits, gcodeproc_bridge::Limits& processorLimits);

// ---- Raft -> raft.cpp ---------------------------------------------------------
double raft_emit(GcodeWriter& writer, const Params& params, std::vector<LayerData>& layers, double lineWidth, int raftLayerCount,
                 int travelFeed, int firstLayerFeed, SeamContext& seamContext, const LayerFlushCallback& flush_layer);

// ---- PASS 2 precomputation -> pass2.cpp ---------------------------------------
EmitPrecompute precompute_layer_emit(const SliceContext& context, int layerIndex);
// One layer's fill area split as PASS2 prints it (solid already has the exposed bridge taken out).
struct ShellRegions { Paths gap, fillCore, topSolid, solid, bridge, sparse; };
ShellRegions shell_regions(const SliceContext& context, int layerIndex);
// Internal bridges over sparse infill, for the adaptive/support cubic octree (fill_bridge::prepare_slice_fill).
std::vector<fill_bridge::BridgeSurface> internal_bridges(const SliceContext& context);
// Combines sparse infill regions across consecutive layers up to nozzle_diameter / infill_combination_max_layer_height
//  (upstream PrintObject::combine_infill). Shared by single-material (pass2.cpp) and multi-material (slice_mm.cpp).
std::vector<CombinedInfillLayer> combine_infill_layers(const std::vector<Paths>& sparseByLayer,
                                                       const std::vector<double>& layerThicknesses,
                                                       const Params& params);
void combine_infill_prepare(SliceContext& context);

// ---- Finish: stats object -> finish.cpp ---------------------------------------
em::val build_stats(const SliceContext& context, const GcodeWriter& writer, const gcode_time::Result& timeEstimate,
                    const std::string& engine_used, const gcode_time::Limits& timeLimits,
                    bool over_bed, bool streaming, bool economy,
                    double phaseStartMs, double pass1EndMs, double surfaceEndMs, double supportEndMs, double flushMs);
