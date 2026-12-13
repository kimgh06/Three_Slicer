// Stage-8 bridge: plain-type interface to the ported OrcaSlicer Fill/ framework (real FillGyroid,
// FillHoneycomb, Fill3DHoneycomb, FillCrossHatch, FillConcentric). slicer_core.cpp includes ONLY
// this header (no Slic3r types), same isolation pattern as arachne_bridge.
#pragma once
#include <vector>
#include <utility>
#include <string>
#include <cstddef>

namespace fill_bridge {
using MillimetrePath = std::vector<std::pair<double,double>>;   // polygon/polyline as (x,y) mm

// region_mm[0] = outer contour, [1..] = holes (mm, kernel coords).
// pattern: "gyroid" | "honeycomb" | "3dhoneycomb" | "crosshatch" | "concentric", and since issue 80 "cubic" |
//  "quartercubic" | "tri-hexagon" | "alignedrectilinear" | "lateral-lattice" | "lateral-honeycomb" | "crosszag" |
//  "adaptivecubic" | "supportcubic" (the last two need prepare_slice_fill first).
// density in <0,1>, spacing_mm = base line width, angle_deg, z_mm (unscaled), layer_id.
// Returns infill polylines (each = (x,y) mm). Empty on unknown pattern / empty region.
// thickness_layers / thickness_mm carry infill_combination's merged span (1 / -1 = normal single layer).
std::vector<MillimetrePath> generate_fill(const std::vector<MillimetrePath>& region_mm, const std::string& pattern,
                                double density, double spacing_mm, double angle_deg,
                                double z_mm, int layer_id,
                                int thickness_layers = 1, double thickness_mm = -1.0);

// Issue 80: what the patterns ported since read beyond generate_fill's arguments. Upstream hands them to every Fill
//  through FillParams from the region config (Fill.cpp, Layer::make_fills); the kernel has one region per slice, so
//  they are set once per slice. Defaults are upstream's.
struct SliceFillOptions {
  double lateral_lattice_angle_1 = -45.0;   // degrees
  double lateral_lattice_angle_2 = 45.0;    // degrees
  double infill_shift_step = 0.4;           // mm, crosszag's per-layer shift
};

// An internal bridge over sparse infill, at the bottom of its layer (upstream's surfaces_w_bottom_z): rings[0] is the
//  outline, rings[1..] its holes, mm in the kernel's frame; z_mm in the same frame as generate_fill's z.
struct BridgeSurface {
  double z_mm = 0;
  std::vector<MillimetrePath> rings;
};

// Set the options above and, for adaptivecubic / supportcubic, build the octree they read: upstream's
//  PrintObject::prepare_adaptive_infill_data over the seated mesh (9 floats per triangle, mm, z shifted by
//  z_shift_mm so it matches the z generate_fill is given) plus the internal bridges, which upstream adds to both
//  octrees as overhangs. density in <0,1>, line_width_mm is the sparse infill width. Any other pattern drops a
//  previous slice's octree. Call before the layers are filled.
void prepare_slice_fill(const float* triangles, size_t triangle_count, double z_shift_mm, const std::string& pattern,
                        double density, double line_width_mm, const std::vector<BridgeSurface>& bridges,
                        const SliceFillOptions& options);

// Whether prepare_slice_fill builds an octree for this pattern, so the caller knows to gather the bridges.
bool pattern_reads_octree(const std::string& pattern);

// The length (mm) of path chain_and_reorder_extrusion_entities (ShortestPath.cpp) keeps out of a fixed layer: a 10 mm
//  path in a collection whose first child is an empty collection, and a 5 mm path in a collection whose last child is a
//  path without points. 15 when both are kept; upstream's check dropped both collections whole. test.mjs pins it.
double chain_reorder_kept_length();
} // namespace fill_bridge
