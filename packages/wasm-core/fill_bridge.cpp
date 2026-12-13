// Stage-8 bridge impl: builds an ExPolygon from kernel contours, runs the real ported Fill pattern,
// returns polylines (mm). Only TU where slicer_core meets Slic3r Fill/Surface types.
#include "fill_bridge.h"
#include "arachne_port/libslic3r/Fill/FillBase.hpp"
#include "arachne_port/libslic3r/Surface.hpp"
#include "arachne_port/libslic3r/ExPolygon.hpp"
#include "arachne_port/libslic3r/Geometry.hpp"
#include "arachne_port/libslic3r/ExtrusionEntityCollection.hpp"
#include "arachne_port/libslic3r/ShortestPath.hpp"
#include "arachne_port/libslic3r/Fill/FillAdaptive.hpp"
#include <admesh/stl.h>
#include <earcut/earcut.hpp>
#include <array>
#include <memory>
#include <cmath>

using namespace Slic3r;

namespace fill_bridge {

static inline coord_t scale_to_coordinate(double millimetres) { return (coord_t) std::llround(millimetres / SCALING_FACTOR); }
static inline double  unscale_to_mm(coord_t scaled) { return double(scaled) * SCALING_FACTOR; }

static InfillPattern pat_from_name(const std::string& name) {
    if (name=="gyroid")       return ipGyroid;
    if (name=="honeycomb")    return ipHoneycomb;
    if (name=="3dhoneycomb")  return ip3DHoneycomb;
    if (name=="crosshatch")   return ipCrossHatch;
    if (name=="concentric")   return ipConcentric;
    // Issue 80: upstream's names (PrintConfig.cpp s_keys_map_InfillPattern) for the patterns ported since.
    if (name=="cubic")              return ipCubic;
    if (name=="quartercubic")       return ipQuarterCubic;
    if (name=="tri-hexagon")        return ipStars;
    if (name=="alignedrectilinear") return ipAlignedRectilinear;
    if (name=="lateral-lattice")    return ipLateralLattice;
    if (name=="lateral-honeycomb")  return ipLateralHoneycomb;
    if (name=="crosszag")           return ipCrossZag;
    if (name=="adaptivecubic")      return ipAdaptiveCubic;
    if (name=="supportcubic")       return ipSupportCubic;
    return ipCount; // unknown
}

// One slice at a time per module instance (a worker owns its kernel), so the per-slice state lives here.
// ponytail: file-level state, set by prepare_slice_fill before PASS2 and only read while the layers fill in parallel.
static SliceFillOptions g_options;
static FillAdaptive::OctreePtr g_adaptive_octree;
static FillAdaptive::OctreePtr g_support_octree;

bool pattern_reads_octree(const std::string& pattern) {
    const InfillPattern infill_pattern = pat_from_name(pattern);
    return infill_pattern == ipAdaptiveCubic || infill_pattern == ipSupportCubic;
}

// upstream triangulate_expolygon_3d(surface.expolygon, bottom_z): the octree only asks which cubes a triangle
//  touches, so any triangulation of the area does; earcut is the header-only one already in third_party.
static void append_bridge_triangles(const BridgeSurface& bridge, std::vector<Vec3d>& out) {
    using Ring = std::vector<std::array<double, 2>>;
    std::vector<Ring> polygon;
    std::vector<Vec2d> flat;
    for (const MillimetrePath& ring : bridge.rings) {
        if (ring.size() < 3) continue;
        Ring points;
        points.reserve(ring.size());
        for (const auto& point : ring) {
            points.push_back({ point.first, point.second });
            flat.emplace_back(point.first, point.second);
        }
        polygon.push_back(std::move(points));
    }
    if (polygon.empty()) return;
    for (uint32_t index : mapbox::earcut<uint32_t>(polygon))
        out.emplace_back(flat[index].x(), flat[index].y(), bridge.z_mm);
}

void prepare_slice_fill(const float* triangles, size_t triangle_count, double z_shift_mm, const std::string& pattern,
                        double density, double line_width_mm, const std::vector<BridgeSurface>& bridges,
                        const SliceFillOptions& options)
{
    g_options = options;
    g_adaptive_octree.reset();
    g_support_octree.reset();
    const InfillPattern infill_pattern = pat_from_name(pattern);
    if (infill_pattern != ipAdaptiveCubic && infill_pattern != ipSupportCubic) return;
    if (triangles == nullptr || triangle_count == 0 || density <= 0 || line_width_mm <= 0) return;
    // adaptive_fill_line_spacing: extrusion_width / ((density / 100) * 0.333333333), density there in percent.
    const double line_spacing = line_width_mm / (density * 0.333333333);
    // prepare_adaptive_infill_data: the mesh rotated into the octree's frame. The kernel's triangles are already where
    //  the layers are cut (upstream's trafo_centered), so only the octree rotation and the raft shift apply.
    indexed_triangle_set mesh;
    mesh.vertices.reserve(triangle_count * 3);
    mesh.indices.reserve(triangle_count);
    const Eigen::Matrix3d to_octree = FillAdaptive::transform_to_octree().toRotationMatrix();
    for (size_t triangle = 0; triangle < triangle_count; ++triangle) {
        const float* corners = triangles + triangle * 9;
        for (int corner = 0; corner < 3; ++corner) {
            const Vec3d seated(corners[corner * 3], corners[corner * 3 + 1], corners[corner * 3 + 2] + z_shift_mm);
            mesh.vertices.emplace_back((to_octree * seated).cast<float>());
        }
        const int first = int(triangle * 3);
        mesh.indices.emplace_back(first, first + 1, first + 2);
    }
    // prepare_adaptive_infill_data: the internal bridges, triangulated at their bottom z and rotated likewise, go into
    //  both octrees as overhangs (support cubic does not filter them by facing, as it does the mesh).
    std::vector<Vec3d> bridge_overhangs;
    for (const BridgeSurface& bridge : bridges) append_bridge_triangles(bridge, bridge_overhangs);
    for (Vec3d& point : bridge_overhangs) point = (to_octree * point).eval();
    if (infill_pattern == ipAdaptiveCubic)
        g_adaptive_octree = FillAdaptive::build_octree(mesh, bridge_overhangs, line_spacing, false);
    else
        g_support_octree = FillAdaptive::build_octree(mesh, bridge_overhangs, line_spacing, true);
}

static Polygon to_polygon(const MillimetrePath& polygon_mm) {
    Polygon polygon;
    polygon.points.reserve(polygon_mm.size());
    for (const auto& point : polygon_mm) polygon.points.emplace_back(scale_to_coordinate(point.first), scale_to_coordinate(point.second));
    return polygon;
}

std::vector<MillimetrePath> generate_fill(const std::vector<MillimetrePath>& region_mm, const std::string& pattern,
                                double density, double spacing_mm, double angle_deg,
                                double z_mm, int layer_id,
                                int thickness_layers, double thickness_mm)
{
    std::vector<MillimetrePath> out;
    InfillPattern infill_pattern = pat_from_name(pattern);
    if (infill_pattern == ipCount || region_mm.empty() || region_mm[0].size() < 3) return out;

    ExPolygon region;
    region.contour = to_polygon(region_mm[0]);
    for (size_t i = 1; i < region_mm.size(); ++i)
        if (region_mm[i].size() >= 3) region.holes.push_back(to_polygon(region_mm[i]));

    std::unique_ptr<Fill> fill(Fill::new_from_type(infill_pattern));
    if (!fill) return out;
    if (infill_pattern == ipAdaptiveCubic || infill_pattern == ipSupportCubic) {
        // Without an octree (prepare_slice_fill not run, or a support-only octree with nothing to support) there are no
        //  lines; the kernel then fills the region as rectilinear, which is what it did before issue 80.
        fill->adapt_fill_octree = g_adaptive_octree.get();
        if (infill_pattern == ipSupportCubic) fill->adapt_fill_octree = g_support_octree.get();
        if (!fill->adapt_fill_octree) return out;
    }
    fill->spacing        = spacing_mm;
    fill->z              = z_mm;
    fill->layer_id       = (size_t) std::max(0, layer_id);
    fill->angle          = float(angle_deg * M_PI / 180.0);
    fill->bounding_box   = get_extents(region);
    fill->loop_clipping  = 0;
    fill->link_max_length= 0;
    fill->overlap        = 0;

    FillParams params;
    double fill_density = density;
    if (density <= 0) fill_density = 0.15;
    params.density     = float(fill_density);
    params.dont_adjust = true;
    // Issue 80: the FillParams upstream's Layer::make_fills sets for these patterns (Fill.cpp).
    params.pattern                 = infill_pattern;
    params.lateral_lattice_angle_1 = g_options.lateral_lattice_angle_1;
    params.lateral_lattice_angle_2 = g_options.lateral_lattice_angle_2;
    if (infill_pattern == ipCrossZag) {
        size_t effective_layer = fill->layer_id;
        if (thickness_layers > 1) effective_layer = fill->layer_id / (size_t)thickness_layers;
        const double shift = scale_(g_options.infill_shift_step) * double(effective_layer / 2);
        if (effective_layer % 2 == 0) params.horiz_move -= float(shift);
        else                          params.horiz_move += float(shift);
    }

    Surface surface(stInternal, region);
    if (thickness_layers > 1) surface.thickness_layers = (unsigned short)thickness_layers;
    if (thickness_mm > 0.0) surface.thickness = thickness_mm;
    Polylines polylines;
    try { polylines = fill->fill_surface(&surface, params); }
    catch (...) { return out; }

    for (const Polyline& polyline : polylines) {
        MillimetrePath path_mm;
        path_mm.reserve(polyline.points.size());
        for (const Point& point : polyline.points) path_mm.push_back({ unscale_to_mm(point.x()), unscale_to_mm(point.y()) });
        if (path_mm.size() >= 2) out.push_back(std::move(path_mm));
    }
    return out;
}

static double path_length_mm(const ExtrusionEntity *entity) {
    double length = 0;
    if (auto collection = dynamic_cast<const ExtrusionEntityCollection *>(entity))
        for (const ExtrusionEntity *child : collection->entities) length += path_length_mm(child);
    if (auto path = dynamic_cast<const ExtrusionPath *>(entity))
        length += path->polyline.length() * SCALING_FACTOR;
    return length;
}

double chain_reorder_kept_length() {
    auto path_of_length = [](double length_mm) {
        ExtrusionPath path(erSupportMaterial, 0.1, 0.42f, 0.2f);
        Polyline line;
        line.points = { Point(0, 0), Point(scale_to_coordinate(length_mm), 0) };
        path.polyline = Polyline3(line);
        return path;
    };
    ExtrusionEntityCollection layer;
    auto *empty_first = new ExtrusionEntityCollection();
    empty_first->entities.push_back(new ExtrusionEntityCollection());
    empty_first->append(path_of_length(10));
    auto *empty_last = new ExtrusionEntityCollection();
    empty_last->append(path_of_length(5));
    empty_last->append(ExtrusionPath(erSupportMaterial));
    layer.entities.push_back(empty_first);
    layer.entities.push_back(empty_last);
    chain_and_reorder_extrusion_entities(layer.entities);
    return path_length_mm(&layer);
}
} // namespace fill_bridge
