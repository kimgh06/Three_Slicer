// pass2.cpp — extracted verbatim from slicer_core.cpp (pure code move; no behavior change).
//  The PASS 2 per-layer precomputation, formerly a lambda inside slice(). slice() now keeps a one-line lambda
//  (precomputeLayer) that forwards to this, so every call site is untouched.
#include "slice_ctx.h"

#include "clip_util.h"
#include "geom_helpers.h"
#include "fill_bridge.h"

#include <algorithm>
#include <cmath>
#include <string>
#include <vector>
#ifdef PROFILE_WAVE
#include <cstdio>
#include <emscripten/emscripten.h>
#endif

// The split of one layer's fill area into gap fill, shells, exposed bridge and sparse infill. Moved out of
//  precompute_layer_emit unchanged so the adaptive/support cubic octree (issue 80) reads the same regions PASS2 prints.
ShellRegions shell_regions(const SliceContext& context, int layerIndex) {
    const Params& params = *context.params;
    const std::vector<LayerData>& layers = *context.layers;
    const int layerCount = context.layerCount;
    const double lineWidth = context.lineWidth;
    const LayerData& layer = layers[layerIndex];
    // Gap fill. The classic generator already produced it (medial axis, variable width) and took it out of layer.fill, as
    //  upstream's process_classic does. Arachne mode keeps the approximation it had: the morphological-open leftover of
    //  the fill (gaps narrower than w) filled with single-width lines, open(X)=dilate(erode(X)), leftover = X−open,
    //  excluded from fillCore to prevent double extrusion.
    ShellRegions out;
    Paths& gap = out.gap;
    Paths& fillCore = out.fillCore;
    fillCore = layer.fill;
    if (params.has_gap_fill() && params.wall_generator == "arachne" && !layer.fill.empty()) {
      Paths opened = morph_open(layer.fill, lineWidth*0.5);
      gap = clip_paths(layer.fill, opened, ctDifference);
      gap = offset_paths(offset_paths(gap, -lineWidth*0.1), lineWidth*0.1);            // remove noise below 0.2w
      if (!gap.empty()) fillCore = clip_paths(layer.fill, gap, ctDifference);
    }

    Paths& topSolid = out.topSolid;
    const int topEnd = std::min(layerCount - 1, layerIndex + params.top_shell_layers - 1);
    int topCount = 0, topOnly = -1;
    for (int j = layerIndex; j <= topEnd; ++j) {
      if (!layers[j].topSurface.empty()) { ++topCount; topOnly = j; }
    }
    if (topCount == 1) {
      topSolid = layers[topOnly].topSurface;
    } else if (topCount > 1) {
      Clipper clipper;
      for (int j = layerIndex; j <= topEnd; ++j) {
        if (!layers[j].topSurface.empty()) clipper.AddPaths(layers[j].topSurface, ptSubject, true);
      }
      clipper.Execute(ctUnion, topSolid, pftNonZero, pftNonZero);
    }
    Paths bottomSolid;
    const int botStart = std::max(0, layerIndex - params.bottom_shell_layers + 1);
    int botCount = 0, botOnly = -1;
    for (int j = botStart; j <= layerIndex; ++j) {
      if (!layers[j].bottomSurface.empty()) { ++botCount; botOnly = j; }
    }
    if (botCount == 1) {
      bottomSolid = layers[botOnly].bottomSurface;
    } else if (botCount > 1) {
      Clipper clipper;
      for (int j = botStart; j <= layerIndex; ++j) {
        if (!layers[j].bottomSurface.empty()) clipper.AddPaths(layers[j].bottomSurface, ptSubject, true);
      }
      clipper.Execute(ctUnion, bottomSolid, pftNonZero, pftNonZero);
    }
    if (params.gap_fill_target == "topbottom" && topSolid.empty() && bottomSolid.empty() && !gap.empty()) {
      gap.clear();
      fillCore = layer.fill;
    }
    Paths& solid = out.solid;
    solid = clip_paths(union_paths(topSolid, bottomSolid), fillCore, ctIntersection);
    // Bridge: the part of this layer's (layerIndex>0) exposed bottom ∩ solid that is not held up by support -> fan 100% + bridge_speed slowdown
    // Sparse is what the shells leave, bridge included: taken from solid AFTER the bridge was split out, it also
    //  covered the bridge, which then printed twice on the bridge layer (measured on the table fixture: 727 mm of
    //  bridge and 121 mm of sparse over the same slab, 39 mm of it over air).
    out.sparse = clip_paths(fillCore, solid, ctDifference);
    Paths& bridge = out.bridge;
    if (layerIndex>0 && !layer.bottomSurface.empty()) {
      bridge = clip_paths(solid, layer.bottomSurface, ctIntersection);
      if (params.enable_support && !layers[layerIndex-1].supportInterface.empty())
        bridge = clip_paths(bridge, offset_paths(layers[layerIndex-1].supportInterface, lineWidth), ctDifference);   // a support contact surface is not a bridge
      if (!bridge.empty()) solid = clip_paths(solid, bridge, ctDifference);            // split it out of the regular solid
    }
    return out;
}

// upstream's internal bridges over infill (PrintObject::bridge_over_infill's candidates, surfaces_w_bottom_z): where a
//  layer's solid infill rests on the layer below's sparse infill, at the layer's bottom. They go into the adaptive and
//  support cubic octrees, so the infill under them is dense enough to carry them.
std::vector<fill_bridge::BridgeSurface> internal_bridges(const SliceContext& context) {
    const std::vector<LayerData>& layers = *context.layers;
    std::vector<fill_bridge::BridgeSurface> out;
    if (context.params->spiral_mode) return out;   // PASS2 prints no infill in spiral mode
    Paths sparseBelow;
    for (int layerIndex = 0; layerIndex < context.layerCount; ++layerIndex) {
        const LayerData& layer = layers[layerIndex];
        if (layer.contour.empty()) {   // PASS2 leaves an empty layer at support only
            sparseBelow.clear();
            continue;
        }
        const ShellRegions regions = shell_regions(context, layerIndex);
        if (!sparseBelow.empty() && !regions.solid.empty()) {
            const double bottomZ = layer.z - layer.thickness + context.zShift;
            for (const Paths& component : split_components(clip_paths(regions.solid, sparseBelow, ctIntersection))) {
                fill_bridge::BridgeSurface bridge;
                bridge.z_mm = bottomZ;
                for (const Path& ring : component) {
                    fill_bridge::MillimetrePath ringMm;
                    ringMm.reserve(ring.size());
                    for (const IntPoint& point : ring) ringMm.push_back({ point.x() * INV, point.y() * INV });
                    bridge.rings.push_back(std::move(ringMm));
                }
                out.push_back(std::move(bridge));
            }
        }
        sparseBelow = regions.sparse;
    }
    return out;
}

// Combines sparse infill regions across consecutive layers (upstream PrintObject::combine_infill).
//  Skips layer 0 (first print layer stays single-layer height). Groups subsequent layers while their summed height
//  stays within min(infill_combination_max_layer_height, nozzle_diameter), intersects the group's sparse regions,
//  removes the clearance-expanded intersection from all layers in the group, and places the intersection on the
//  uppermost layer with the summed thickness.
std::vector<CombinedInfillLayer> combine_infill_layers(const std::vector<Paths>& sparseByLayer,
                                                       const std::vector<double>& layerThicknesses,
                                                       const Params& params) {
  const int layerCount = (int)sparseByLayer.size();
  std::vector<CombinedInfillLayer> out;
  if (!params.infill_combination || params.infill_density <= 1e-4 || params.spiral_mode || layerCount <= 1) return out;

  double maxCombinedHeight = params.nozzle_diameter;
  if (params.infill_combination_max_layer_height > 0.0)
    maxCombinedHeight = std::min(params.infill_combination_max_layer_height, params.nozzle_diameter);
  if (maxCombinedHeight <= 1e-6) return out;

  std::vector<int> combine(layerCount, 0);
  {
    double currentHeight = 0.0;
    int numLayers = 0;
    constexpr double EPS = 1e-4;
    for (int i = 0; i < layerCount; ++i) {
      if (i == 0) continue;   // skip first print layer (matches upstream layer->id() == 0)
      if (currentHeight + layerThicknesses[i] >= maxCombinedHeight + EPS) {
        combine[i - 1] = numLayers;
        currentHeight = 0.0;
        numLayers = 0;
      }
      currentHeight += layerThicknesses[i];
      ++numLayers;
    }
    combine[layerCount - 1] = numLayers;
  }

  out.resize(layerCount);
  for (int i = 0; i < layerCount; ++i) out[i].uncombinedSparse = sparseByLayer[i];

  const double perimeterWidth = params.inner_wall_line_width;
  const double solidWidth = params.internal_solid_infill_line_width;
  const bool grownPattern =
      params.sparse_infill_pattern == "rectilinear" ||
      params.sparse_infill_pattern == "grid" ||
      params.sparse_infill_pattern == "zigzag" ||
      params.sparse_infill_pattern == "honeycomb" ||
      params.sparse_infill_pattern == "lateral-lattice" ||
      params.sparse_infill_pattern == "lateral-honeycomb" ||
      params.sparse_infill_pattern == "alignedrectilinear";
  double solidFactor = 0.5;
  if (grownPattern) solidFactor = 1.5;
  const double clearanceOffset = 0.5 * perimeterWidth + solidFactor * solidWidth;

  for (int layerIndex = 0; layerIndex < layerCount; ++layerIndex) {
    const int numLayers = combine[layerIndex];
    if (numLayers <= 1) continue;
    const int startLayer = layerIndex + 1 - numLayers;
    Paths intersection = sparseByLayer[startLayer];
    for (int j = startLayer + 1; j <= layerIndex && !intersection.empty(); ++j)
      intersection = clip_paths(sparseByLayer[j], intersection, ctIntersection);
    if (intersection.empty()) continue;

    const Paths intersectionWithClearance = offset_paths(intersection, clearanceOffset);
    double totalThickness = 0.0;
    for (int j = startLayer; j <= layerIndex; ++j) {
      totalThickness += layerThicknesses[j];
      out[j].uncombinedSparse = clip_paths(sparseByLayer[j], intersectionWithClearance, ctDifference);
    }
    out[layerIndex].combinedSparse = std::move(intersection);
    out[layerIndex].combinedThickness = totalThickness;
    out[layerIndex].combinedLayers = numLayers;
  }
  return out;
}

void combine_infill_prepare(SliceContext& context) {
  const Params& params = *context.params;
  if (!params.infill_combination || params.infill_density <= 1e-4 || params.spiral_mode || context.layerCount <= 1) return;
  const std::vector<LayerData>& layers = *context.layers;
  const int layerCount = context.layerCount;
  std::vector<Paths> sparseByLayer(layerCount);
  std::vector<double> layerThicknesses(layerCount, 0.0);
  for (int layerIndex = 0; layerIndex < layerCount; ++layerIndex) {
    layerThicknesses[layerIndex] = layers[layerIndex].thickness;
    if (layers[layerIndex].contour.empty()) continue;
    sparseByLayer[layerIndex] = shell_regions(context, layerIndex).sparse;
  }
  context.combinedInfill = combine_infill_layers(sparseByLayer, layerThicknesses, params);
}

EmitPrecompute precompute_layer_emit(const SliceContext& context, int layerIndex) {
  const Params& params = *context.params;
  std::vector<LayerData>& layers = *context.layers;
  const int layerCount = context.layerCount;
  const int raftLayers = context.raftLayerCount;
  const double lineWidth = context.lineWidth;
  const double zShift = context.zShift;
  const double sparse_spacing = context.sparse_spacing;
  const double solid_spacing = context.solid_spacing;
  const double support_spacing = context.support_spacing;
  const bool ironOn = context.ironOn;
    EmitPrecompute precompute;
    LayerData& layer = layers[layerIndex];
    const double layerZ = layer.z + zShift;
    // The overhang fan's region: the layer below offset by w*(0.5 - threshold) (GcodeWriter::overhang_area). Not on the first
    //  object layer, which upstream skips too (on_first_layer / object_layer_over_raft).
    if (context.overhangOverlap >= 0 && layerIndex > 0 && !layers[layerIndex-1].contour.empty())
      precompute.overhangArea = offset_paths(layers[layerIndex-1].contour, lineWidth * (0.5 - context.overhangOverlap));
    // reduce_infill_retraction's region: the slice without its exposed top and bottom (upstream's internal surfaces).
    if (context.reduceInfillRetraction && !layer.contour.empty()) {
      precompute.internalArea = clip_paths(layer.contour, layer.topSurface, ctDifference);
      precompute.internalArea = clip_paths(precompute.internalArea, layer.bottomSurface, ctDifference);
    }
    double supportSpeed;
    if (layerIndex==0) supportSpeed = params.first_layer_speed;
    else supportSpeed = params.print_speed;
    precompute.supportFeed = (int)std::llround(supportSpeed*60);
    // Support lines — shared whether or not there is a model (same formulas as the empty-layer branch)
    double supportAngleOffset;
    if (layerIndex % 2) supportAngleOffset = -45.0;
    else supportAngleOffset = 45.0;
    const double supportBaseAngle      = params.support_angle + supportAngleOffset;
    const double supportInterfaceAngle = supportBaseAngle + 90.0;
    auto resolvePattern = [](const std::string& pattern) -> std::string {
      if (pattern=="default"||pattern=="auto"||pattern=="rectilinear-grid") return std::string("rectilinear");
      return pattern;
    };
    double interfaceSpacing;
    if (params.support_interface_spacing > 1e-6) interfaceSpacing = lineWidth + params.support_interface_spacing;
    else interfaceSpacing = solid_spacing;
    if (params.enable_support && !layer.supportInterface.empty())
      precompute.supportInterfaceLines = build_sparse(layer.supportInterface, resolvePattern(params.support_interface_pattern), supportInterfaceAngle, interfaceSpacing, layerIndex, layerZ, lineWidth, 1.0);
    if (params.enable_support && !layer.supportBase.empty())
      precompute.supportBaseLines = build_sparse(layer.supportBase, resolvePattern(params.support_base_pattern), supportBaseAngle, support_spacing, layerIndex, layerZ, lineWidth, params.support_density);
    // An empty layer prints support only, at supportFeed — the speed the kernel always used there.
    precompute.feeds = role_feeds(params, layerIndex==0 && raftLayers==0, layerIndex + raftLayers, raftLayers, precompute.supportFeed, precompute.supportFeed, -1.0);
    if (layer.contour.empty() || params.spiral_mode) return precompute;   // empty layer = support only, spiral = precompute unused

#ifdef PROFILE_WAVE
    double p2_t0 = emscripten_get_now();
#endif
    const ShellRegions regions = shell_regions(context, layerIndex);
#ifdef PROFILE_WAVE
    double p2_t1 = emscripten_get_now();
#endif
    const Paths& gap = regions.gap;
    const Paths& fillCore = regions.fillCore;
    const Paths& topSolid = regions.topSolid;
    Paths solid = regions.solid;
    const Paths& bridge = regions.bridge;
    const Paths& sparse = regions.sparse;
    precompute.hasTopBottom = !topSolid.empty() || !layers[layerIndex].bottomSurface.empty() || !solid.empty();
    if (params.has_gap_fill() && !gap.empty()) {
      precompute.gapLines = infill_clipped(gap, params.infill_angle, lineWidth);
      if (params.filter_out_gap_fill > 0.0) {
        precompute.gapLines.erase(
          std::remove_if(precompute.gapLines.begin(), precompute.gapLines.end(),
            [&](const Path& p) { return paths_length(Paths{p}, false) < params.filter_out_gap_fill; }),
          precompute.gapLines.end());
      }
    }
    double solidAngle;
    if (layerIndex%2==0) solidAngle = 45.0;
    else solidAngle = 135.0;
    // Upstream's exposed top (this layer's own top surface) and bottom (its own bottom that is not a bridge) print
    //  with their own flow ratio. The kernel's solid is the shell region, so they are cut out of it here, after
    //  sparse is taken, and only when the ratio makes them print differently: with both at 1 nothing is split.
    Paths topExposed, bottomExposed;
    if (params.top_solid_infill_flow_ratio != 1.0 && !layer.topSurface.empty()) {
      topExposed = clip_paths(solid, layer.topSurface, ctIntersection);
      if (!topExposed.empty()) solid = clip_paths(solid, topExposed, ctDifference);
    }
    if (params.bottom_solid_infill_flow_ratio != 1.0 && !layer.bottomSurface.empty()) {
      bottomExposed = clip_paths(solid, layer.bottomSurface, ctIntersection);
      if (!bottomExposed.empty()) solid = clip_paths(solid, bottomExposed, ctDifference);
    }
    // Stage 21: per-feature widths (the first layer uses the initial_layer values throughout). With the defaults (every feature 0 -> line_width) the values are identical -> no regression.
    bool firstLayer = (layerIndex==0 && raftLayers==0);
    double solidWidth  = params.internal_solid_infill_line_width;
    double topWidth    = params.top_surface_line_width;
    if (firstLayer) {
      solidWidth = params.initial_layer_line_width;
      topWidth   = params.initial_layer_line_width;
    }
    // Splitting the top surface out of solid (applying top_surface_line_width) happens only when the widths differ — otherwise it stays one solid (no regression).
    Paths topPart, restSolid = solid;
    if (!topSolid.empty() && std::abs(topWidth - solidWidth) > 1e-6) {
      topPart   = clip_paths(solid, topSolid, ctIntersection);
      restSolid = clip_paths(solid, topPart, ctDifference);
    }
    if (!restSolid.empty()) precompute.solidLines = infill_clipped(restSolid, solidAngle, solid_spacing);
#ifdef PROFILE_WAVE
    double p2_t2 = emscripten_get_now();
#endif
    if (!precompute.solidLines.empty()) sort_monotonic(precompute.solidLines, solidAngle);
    if (!topPart.empty()) precompute.topLines = infill_clipped(topPart, solidAngle, solid_spacing);
    if (!precompute.topLines.empty()) sort_monotonic(precompute.topLines, solidAngle);
    if (!bridge.empty()) precompute.bridgeLines = infill_clipped(bridge, solidAngle, solid_spacing);
    if (!topExposed.empty()) {
      precompute.topExposedLines = infill_clipped(topExposed, solidAngle, solid_spacing);
      sort_monotonic(precompute.topExposedLines, solidAngle);
    }
    if (!bottomExposed.empty()) {
      precompute.bottomLines = infill_clipped(bottomExposed, solidAngle, solid_spacing);
      sort_monotonic(precompute.bottomLines, solidAngle);
    }
#ifdef PROFILE_WAVE
    double p2_t3 = emscripten_get_now();
#endif
    if (sparse_spacing>0) {
      if (!context.combinedInfill.empty()) {
        const CombinedInfillLayer& combined = context.combinedInfill[layerIndex];
        if (!combined.uncombinedSparse.empty())
          precompute.sparseLines = build_sparse(combined.uncombinedSparse, params.sparse_infill_pattern, params.infill_angle, sparse_spacing, layerIndex, layerZ, lineWidth, params.infill_density);
        if (!combined.combinedSparse.empty() && combined.combinedThickness > 0.0) {
          precompute.combinedSparseLines = build_sparse(combined.combinedSparse, params.sparse_infill_pattern, params.infill_angle, sparse_spacing, layerIndex, layerZ, lineWidth, params.infill_density, combined.combinedLayers, combined.combinedThickness);
          precompute.combinedSparseThickness = combined.combinedThickness;
        }
      } else if (!sparse.empty()) {
        precompute.sparseLines = build_sparse(sparse, params.sparse_infill_pattern, params.infill_angle, sparse_spacing, layerIndex, layerZ, lineWidth, params.infill_density);
      }
    }
#ifdef PROFILE_WAVE
    double p2_t4 = emscripten_get_now();
    if (layerIndex >= 10 && layerIndex <= 15) {
      fprintf(stderr, "[PROF P2 L%d] shell=%.1fms solid=%.1fms (lines=%zu) other_solid=%.1fms sparse=%.1fms (lines=%zu)\n",
              layerIndex, p2_t1 - p2_t0, p2_t2 - p2_t1, precompute.solidLines.size(), p2_t3 - p2_t2, p2_t4 - p2_t3, precompute.sparseLines.size());
    }
#endif
    // Skirt/brim — stage 33: wiring up skirt_height and brim_object_gap
    if (layerIndex < std::max(1, params.skirt_height) && raftLayers==0) {
      int brimRings = (int)std::llround(params.brim_width / lineWidth);
      precompute.brim = brimRings>0 && layerIndex==0;   // the brim is on the first layer only
      for (int k=0; k<params.skirt_loops; ++k) {
        Paths rings=offset_paths(layer.contour,(params.skirt_distance+lineWidth*0.5+k*lineWidth));
        for (auto& ring:rings) precompute.skirtBrimLoops.push_back(ring);
      }
      Paths& brimTarget = precompute.skirtBrimLoops;                // the brim prints with the skirt unless its own ratio differs
      Paths& brimOwn = precompute.brimLoops;
      const bool ownBrim = params.brim_flow_ratio != 1.0;
      if (layerIndex==0) for (int k=1; k<=brimRings; ++k) {
        Paths rings=offset_paths(layer.contour,(params.brim_object_gap+lineWidth*0.5+k*lineWidth));
        for (auto& ring:rings) {
          if (ownBrim) brimOwn.push_back(ring);
          else brimTarget.push_back(ring);
        }
      }
    }

    double classicLength = 0;   // the classic generator's thin walls and gap fill (its loops are in layer.walls)
    for (const ClassicWall& wall : layer.classicWalls) if (!wall.loop) classicLength += paths_length(Paths{wall.path}, false);
    for (const TreePath& gapPath : layer.classicGapFill) classicLength += paths_length(Paths{gapPath.path}, false);
    double layerLength = walls_length(layer.walls) + paths_length(precompute.solidLines,false) + paths_length(precompute.sparseLines,false)
                    + paths_length(precompute.combinedSparseLines,false)
                    + paths_length(precompute.supportInterfaceLines,false) + paths_length(precompute.supportBaseLines,false) + paths_length(precompute.skirtBrimLoops,true)
                    + paths_length(precompute.gapLines,false) + paths_length(precompute.bridgeLines,false) + classicLength;
    double baseSpeed;
    if (layerIndex==0 && raftLayers==0) baseSpeed = params.first_layer_speed;
    else baseSpeed = params.print_speed;
    double useSpeed = baseSpeed;
    if (!context.cooling && params.slow_down_layer_time > 0 && layerLength > 1e-6 && layerLength/baseSpeed < params.slow_down_layer_time)
      useSpeed = std::min(baseSpeed, std::max(20.0, layerLength / params.slow_down_layer_time));   // slow down small layers (floor 20mm/s)
    precompute.printFeed = (int)std::llround(useSpeed*60);
    precompute.bridgeFeed = (int)std::llround(std::max(5.0, params.bridge_speed)*60);
    double slowDownCap = -1.0;   // the layer-time cap above, for the roles' own speeds when it took effect
    if (useSpeed < baseSpeed) slowDownCap = useSpeed;
    precompute.feeds = role_feeds(params, layerIndex==0 && raftLayers==0, layerIndex + raftLayers, raftLayers, precompute.printFeed, precompute.bridgeFeed, slowDownCap);

    // Precompute the ironing (type10) lines — emission uses pre.ironLines
    if (ironOn && !layer.topSurface.empty()) {
      Paths ironArea = clip_paths(layer.topSurface, fillCore, ctIntersection);
      if (!ironArea.empty()) precompute.ironLines = infill_clipped(ironArea, solidAngle+45.0, std::max(0.05, params.ironing_spacing));
    }
    return precompute;
}
