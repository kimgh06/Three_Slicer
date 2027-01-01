// travel_phase.h — in-kernel per-feature travel ordering (Morton Z-order + bounded-window 2-opt TSP).
//
// Runs directly on C++ `Paths` inside emit_layer.cpp immediately before G-code emission, eliminating JS G-code
// string parsing, reassembly, and readBack overhead. Works natively with M82, M83, G2/G3 arcs, scarf seams,
// pressure equalizer, and multi-material emission.
//
// OFF (0) is the kernel default: nothing here executes, keeping golden output byte-identical.
// ON  (1) reorders each emitted feature group's paths in place to reduce non-extrusion travel distance.
#pragma once
#include "clip_util.h"

namespace travel_phase {

enum Mode { OFF = 0, ON = 1 };
extern int mode;

// Reorder `paths` in place starting from (startX, startY) mm.
// When `reversible` is true (open lines such as infill/support/gap-fill), a path's vertices may be reversed
// if doing so reduces travel distance. No-op when mode == OFF or paths.size() <= 1.
void optimize_paths(Paths& paths, bool reversible, double startX, double startY);

}  // namespace travel_phase
