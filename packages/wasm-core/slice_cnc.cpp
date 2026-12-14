// slice_cnc.cpp — 2.5D CAM kernel, safety motion validator, and GRBL 1.1 / LinuxCNC post-processor.
// Zero ternary operators per repository rules.

#include "slice_cnc.h"
#include "stl_parse.h"
#include "clipper.hpp"
#include "stlsurf.hpp"
#include "triangle.hpp"
#include "cylcutter.hpp"
#include "ballcutter.hpp"
#include "bullcutter.hpp"
#include "conecutter.hpp"
#include "batchdropcutter.hpp"
#include "waterline.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <map>
#include <memory>
#include <set>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

namespace em = emscripten;
using namespace ClipperLib;

namespace {

constexpr double CNC_EPS = 1e-6;
constexpr double CNC_CLIP_SCALE = 10000.0;
constexpr int CNC_STRIDE = 8;
constexpr int CNC_ROLE_TRAVEL = 0;
constexpr int CNC_ROLE_CUT = 12;
constexpr int CNC_ROLE_PLUNGE = 13;
constexpr int CNC_ROLE_LEAD = 14;
constexpr int CNC_MAX_OP_INDEX = 65535;

// ---- Minimal recursive-descent JSON parser -----------------------------------------------------
struct JVal {
  enum Kind { J_NULL, J_BOOL, J_NUM, J_STR, J_ARR, J_OBJ };
  Kind kind = J_NULL;
  bool b = false;
  double num = 0.0;
  std::string str;
  std::vector<JVal> arr;
  std::map<std::string, JVal> obj;

  bool is_obj() const { return kind == J_OBJ; }
  bool is_arr() const { return kind == J_ARR; }
  bool is_num() const { return kind == J_NUM; }
  bool is_str() const { return kind == J_STR; }
  bool is_bool() const { return kind == J_BOOL; }

  const JVal* get(const std::string& k) const {
    if (kind != J_OBJ) return nullptr;
    auto it = obj.find(k);
    if (it == obj.end()) return nullptr;
    return &it->second;
  }
  double num_or(const std::string& k, double def) const {
    const JVal* v = get(k);
    if (v && v->is_num()) return v->num;
    return def;
  }
  bool bool_or(const std::string& k, bool def) const {
    const JVal* v = get(k);
    if (v && v->is_bool()) return v->b;
    return def;
  }
  std::string str_or(const std::string& k, const std::string& def) const {
    const JVal* v = get(k);
    if (v && v->is_str()) return v->str;
    return def;
  }
};

struct JsonParser {
  const std::string& s;
  size_t p = 0;

  void skip_ws() {
    while (p < s.size() && (s[p] == ' ' || s[p] == '\t' || s[p] == '\n' || s[p] == '\r')) ++p;
  }

  JVal parse() {
    skip_ws();
    if (p >= s.size()) return JVal{};
    char c = s[p];
    if (c == '{') return parse_obj();
    if (c == '[') return parse_arr();
    if (c == '"') {
      JVal v;
      v.kind = JVal::J_STR;
      v.str = parse_str();
      return v;
    }
    if (c == 't') {
      p += 4;
      JVal v;
      v.kind = JVal::J_BOOL;
      v.b = true;
      return v;
    }
    if (c == 'f') {
      p += 5;
      JVal v;
      v.kind = JVal::J_BOOL;
      v.b = false;
      return v;
    }
    if (c == 'n') {
      p += 4;
      return JVal{};
    }
    const char* start = s.c_str() + p;
    char* end = nullptr;
    double val = std::strtod(start, &end);
    if (end == start) {
      ++p;
      return JVal{};
    }
    p = static_cast<size_t>(end - s.c_str());
    JVal v;
    v.kind = JVal::J_NUM;
    v.num = val;
    return v;
  }

  std::string parse_str() {
    std::string out;
    if (p < s.size() && s[p] == '"') ++p;
    while (p < s.size() && s[p] != '"') {
      if (s[p] == '\\' && p + 1 < s.size()) {
        ++p;
        if (s[p] == 'n') out.push_back('\n');
        else if (s[p] == 'r') out.push_back('\r');
        else if (s[p] == 't') out.push_back('\t');
        else out.push_back(s[p]);
      } else {
        out.push_back(s[p]);
      }
      ++p;
    }
    if (p < s.size() && s[p] == '"') ++p;
    return out;
  }

  JVal parse_arr() {
    JVal v;
    v.kind = JVal::J_ARR;
    ++p;
    skip_ws();
    if (p < s.size() && s[p] == ']') {
      ++p;
      return v;
    }
    while (p < s.size()) {
      v.arr.push_back(parse());
      skip_ws();
      if (p < s.size() && s[p] == ',') {
        ++p;
        continue;
      }
      if (p < s.size() && s[p] == ']') {
        ++p;
        break;
      }
      break;
    }
    return v;
  }

  JVal parse_obj() {
    JVal v;
    v.kind = JVal::J_OBJ;
    ++p;
    skip_ws();
    if (p < s.size() && s[p] == '}') {
      ++p;
      return v;
    }
    while (p < s.size()) {
      skip_ws();
      std::string key = parse_str();
      skip_ws();
      if (p < s.size() && s[p] == ':') ++p;
      v.obj[key] = parse();
      skip_ws();
      if (p < s.size() && s[p] == ',') {
        ++p;
        continue;
      }
      if (p < s.size() && s[p] == '}') {
        ++p;
        break;
      }
      break;
    }
    return v;
  }
};

// ---- Data structures ---------------------------------------------------------------------------
struct CncBox {
  double min[3] = {0, 0, 0};
  double max[3] = {0, 0, 0};
};

struct CncTool {
  std::string id;
  int number = 1;
  std::string type = "flat";
  double diameter = 6.0;
  double fluteLength = 20.0;
  double exposedLength = 32.0;
  double shankDiameter = 6.0;
  double holderDiameter = 20.0;
  double holderLength = 25.0;
  double cornerRadius = 0.0;
  double vAngle = 90.0;
  bool centerCutting = true;
};

struct CncMotion {
  double x0 = 0, y0 = 0, z0 = 0;
  double x1 = 0, y1 = 0, z1 = 0;
  int role = CNC_ROLE_CUT;
  double feed = 800.0;
  int opIndex = 0;
  int toolNumber = 1;
};

struct CncDiag {
  std::string code;
  std::string opId;
  std::string message;
  bool blocking = true;
};

struct CncHole {
  double x = 0;
  double y = 0;
};

struct CncTab {
  double x = 0;
  double y = 0;
  double width = 5.0;
  double height = 2.0;
};

struct CncOp {
  std::string id;
  bool enabled = true;
  std::string type;
  std::string toolId;
  std::string side = "outside";
  std::string pattern = "offset";
  std::string entryMode = "plunge";
  std::string direction = "ccw";
  std::string cutMode = "climb";
  bool finishPass = false;
  double leadRadius = 0.0;
  double topHeight = 0.0;
  double bottomHeight = -5.0;
  double stepdown = 1.5;
  double stepover = 2.4;
  double feed = 800.0;
  double plunge = 250.0;
  double rpm = 12000.0;
  double radialAllowance = 0.0;
  double axialAllowance = 0.0;
  double peckDepth = 2.0;
  double tolerance = 0.02;
  double angle = 0.0;
  std::vector<CncHole> holes;
  Paths explicitRegion;
  std::vector<CncTab> tabs;
  int autoTabCount = 0;
  double autoTabWidth = 5.0;
  double autoTabHeight = 2.0;
};

// ---- Geometry helpers --------------------------------------------------------------------------
inline cInt to_clip(double v) {
  return static_cast<cInt>(std::llround(v * CNC_CLIP_SCALE));
}

inline double from_clip(cInt v) {
  return static_cast<double>(v) / CNC_CLIP_SCALE;
}

bool validate_mesh(const std::vector<Triangle>& tris, CncBox& out_box) {
  if (tris.empty()) return false;
  out_box.min[0] = out_box.min[1] = out_box.min[2] = 1e30;
  out_box.max[0] = out_box.max[1] = out_box.max[2] = -1e30;
  for (const auto& t : tris) {
    for (int i = 0; i < 3; ++i) {
      const Vertex& v = t.vertices[i];
      if (!std::isfinite(v.x) || !std::isfinite(v.y) || !std::isfinite(v.z)) return false;
      if (v.x < out_box.min[0]) out_box.min[0] = v.x;
      if (v.y < out_box.min[1]) out_box.min[1] = v.y;
      if (v.z < out_box.min[2]) out_box.min[2] = v.z;
      if (v.x > out_box.max[0]) out_box.max[0] = v.x;
      if (v.y > out_box.max[1]) out_box.max[1] = v.y;
      if (v.z > out_box.max[2]) out_box.max[2] = v.z;
    }
  }
  return true;
}

// Project mesh triangles onto XY and union them to recover a conservative 2D silhouette.
Paths extract_mesh_silhouette(const std::vector<Triangle>& tris, double wcs_x, double wcs_y) {
  Paths raw;
  raw.reserve(tris.size());
  for (const auto& t : tris) {
    double x0 = t.vertices[0].x - wcs_x;
    double y0 = t.vertices[0].y - wcs_y;
    double x1 = t.vertices[1].x - wcs_x;
    double y1 = t.vertices[1].y - wcs_y;
    double x2 = t.vertices[2].x - wcs_x;
    double y2 = t.vertices[2].y - wcs_y;
    double area2 = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
    if (std::abs(area2) < 1e-6) continue;
    Path p;
    p.push_back(IntPoint(to_clip(x0), to_clip(y0)));
    if (area2 > 0) {
      p.push_back(IntPoint(to_clip(x1), to_clip(y1)));
      p.push_back(IntPoint(to_clip(x2), to_clip(y2)));
    } else {
      p.push_back(IntPoint(to_clip(x2), to_clip(y2)));
      p.push_back(IntPoint(to_clip(x1), to_clip(y1)));
    }
    raw.push_back(p);
  }
  if (raw.empty()) return {};
  Clipper c;
  c.AddPaths(raw, ptSubject, true);
  Paths out;
  c.Execute(ctUnion, out, pftNonZero, pftNonZero);
  return out;
}

Path make_rect_path(double x0, double y0, double x1, double y1) {
  Path p;
  p.push_back(IntPoint(to_clip(x0), to_clip(y0)));
  p.push_back(IntPoint(to_clip(x1), to_clip(y0)));
  p.push_back(IntPoint(to_clip(x1), to_clip(y1)));
  p.push_back(IntPoint(to_clip(x0), to_clip(y1)));
  return p;
}

std::vector<double> build_z_levels(double top_z, double bottom_z, double stepdown) {
  std::vector<double> zs;
  if (top_z <= bottom_z + CNC_EPS) {
    zs.push_back(bottom_z);
    return zs;
  }
  double z = top_z;
  while (z > bottom_z + CNC_EPS) {
    double next_z = z - stepdown;
    if (next_z < bottom_z) next_z = bottom_z;
    zs.push_back(next_z);
    z = next_z;
  }
  return zs;
}

void add_transfer(std::vector<CncMotion>& out,
                  double& cx, double& cy, double& cz, bool& has_pos,
                  double tx, double ty, double tz,
                  double clearance_z, double retract_z, double plunge_feed,
                  int op_idx, int tool_num) {
  if (!has_pos) {
    out.push_back({tx, ty, clearance_z, tx, ty, clearance_z, CNC_ROLE_TRAVEL, 0.0, op_idx, tool_num});
    cx = tx;
    cy = ty;
    cz = clearance_z;
    has_pos = true;
  } else {
    if (std::hypot(tx - cx, ty - cy) > CNC_EPS) {
      if (cz < clearance_z - CNC_EPS) {
        out.push_back({cx, cy, cz, cx, cy, clearance_z, CNC_ROLE_TRAVEL, 0.0, op_idx, tool_num});
        cz = clearance_z;
      }
      out.push_back({cx, cy, cz, tx, ty, clearance_z, CNC_ROLE_TRAVEL, 0.0, op_idx, tool_num});
      cx = tx;
      cy = ty;
    }
  }
  if (cz > retract_z + CNC_EPS) {
    out.push_back({cx, cy, cz, cx, cy, retract_z, CNC_ROLE_TRAVEL, 0.0, op_idx, tool_num});
    cz = retract_z;
  }
  if (cz > tz + CNC_EPS) {
    out.push_back({cx, cy, cz, tx, ty, tz, CNC_ROLE_PLUNGE, plunge_feed, op_idx, tool_num});
    cz = tz;
  }
}

void emit_closed_loop(std::vector<CncMotion>& out,
                      const Path& loop, double z,
                      double& cx, double& cy, double& cz, bool& has_pos,
                      double clearance_z, double retract_z,
                      double feed, double plunge_feed,
                      int op_idx, int tool_num,
                      const std::vector<CncTab>& tabs, double tab_top_z,
                      const std::string& entry_mode = "plunge",
                      double tool_dia = 6.0,
                      double entry_top_z = 0.0,
                      double lead_radius = 0.0,
                      double lead_air_sign = 1.0) {
  if (loop.size() < 2) return;
  double sx = from_clip(loop[0].x());
  double sy = from_clip(loop[0].y());

  bool has_lead_geom = false;
  double tx = 1.0, ty = 0.0;
  double nx = 0.0, ny = 1.0;
  double acx = sx, acy = sy;
  double entry_x = sx, entry_y = sy;
  if (lead_radius > CNC_EPS) {
    for (size_t i = 1; i < loop.size(); ++i) {
      double dx = from_clip(loop[i].x()) - sx;
      double dy = from_clip(loop[i].y()) - sy;
      double len = std::hypot(dx, dy);
      if (len > CNC_EPS) {
        tx = dx / len;
        ty = dy / len;
        nx = -ty * lead_air_sign;
        ny = tx * lead_air_sign;
        acx = sx + nx * lead_radius;
        acy = sy + ny * lead_radius;
        entry_x = acx - tx * lead_radius;
        entry_y = acy - ty * lead_radius;
        has_lead_geom = true;
        break;
      }
    }
  }
  bool need_lead_in = has_lead_geom;

  double start_z = std::min(retract_z, entry_top_z);
  if ((entry_mode == "ramp" || entry_mode == "helix") && start_z > z + CNC_EPS) {
    // Rapid to XY and descend to entry_top_z in air, then ramp/helix in CNC_ROLE_LEAD
    add_transfer(out, cx, cy, cz, has_pos, entry_x, entry_y, start_z, clearance_z, retract_z, plunge_feed, op_idx, tool_num);
    double dz_total = start_z - z;
    if (entry_mode == "helix") {
      double rh = std::max(0.25, std::min(tool_dia * 0.25, 1.5));
      double pitch = std::max(0.25, std::min(1.0, tool_dia * 0.2));
      int turns = std::max(1, static_cast<int>(std::ceil(dz_total / pitch)));
      int segs_per_turn = 16;
      int total_segs = turns * segs_per_turn;
      double hcx = entry_x - rh;
      double hcy = entry_y;
      double px = entry_x;
      double py = entry_y;
      double pz = start_z;
      for (int k = 1; k <= total_segs; ++k) {
        double frac = static_cast<double>(k) / static_cast<double>(total_segs);
        double ang = frac * turns * 2.0 * M_PI;
        double hx = hcx + rh * std::cos(ang);
        double hy = hcy + rh * std::sin(ang);
        double hz = start_z - dz_total * frac;
        out.push_back({px, py, pz, hx, hy, hz, CNC_ROLE_LEAD, plunge_feed, op_idx, tool_num});
        px = hx; py = hy; pz = hz;
      }
      cx = entry_x; cy = entry_y; cz = z;
    } else if (has_lead_geom) {
      // Linear ramp along lead-in into contour start
      out.push_back({entry_x, entry_y, start_z, sx, sy, z, CNC_ROLE_LEAD, plunge_feed, op_idx, tool_num});
      cx = sx; cy = sy; cz = z;
      need_lead_in = false;
    } else {
      // Contour ramp at ~4 deg slope along the loop
      double tan_slope = 0.07; // ~4 degrees
      double cur_z = start_z;
      double px = sx;
      double py = sy;
      for (int pass = 0; pass < 8 && cur_z > z + CNC_EPS; ++pass) {
        for (size_t i = 0; i < loop.size() && cur_z > z + CNC_EPS; ++i) {
          const IntPoint& b = loop[(i + 1) % loop.size()];
          double bx = from_clip(b.x());
          double by = from_clip(b.y());
          double seg_len = std::hypot(bx - px, by - py);
          if (seg_len < CNC_EPS) continue;
          double max_drop = seg_len * tan_slope;
          double next_z = cur_z - max_drop;
          if (next_z < z) next_z = z;
          out.push_back({px, py, cur_z, bx, by, next_z, CNC_ROLE_LEAD, plunge_feed, op_idx, tool_num});
          px = bx; py = by; cur_z = next_z;
        }
      }
      if (cur_z > z + CNC_EPS) {
        out.push_back({px, py, cur_z, px, py, z, CNC_ROLE_LEAD, plunge_feed, op_idx, tool_num});
        cur_z = z;
      }
      if (std::hypot(px - sx, py - sy) > CNC_EPS) {
        out.push_back({px, py, z, sx, sy, z, CNC_ROLE_LEAD, feed, op_idx, tool_num});
      }
      cx = sx; cy = sy; cz = z;
    }
  } else {
    add_transfer(out, cx, cy, cz, has_pos, entry_x, entry_y, z, clearance_z, retract_z, plunge_feed, op_idx, tool_num);
  }
  if (need_lead_in) {
    // Tangent quarter-circle arc lead-in from (entry_x, entry_y, z) to (sx, sy, z)
    constexpr int LEAD_SEGS = 6;
    double px = entry_x;
    double py = entry_y;
    for (int k = 1; k <= LEAD_SEGS; ++k) {
      double ang = (static_cast<double>(k) / static_cast<double>(LEAD_SEGS)) * (M_PI * 0.5);
      double ax = acx + (-tx * std::cos(ang) - nx * std::sin(ang)) * lead_radius;
      double ay = acy + (-ty * std::cos(ang) - ny * std::sin(ang)) * lead_radius;
      out.push_back({px, py, z, ax, ay, z, CNC_ROLE_LEAD, feed, op_idx, tool_num});
      px = ax;
      py = ay;
    }
    cx = sx;
    cy = sy;
    cz = z;
  }
  for (size_t i = 0; i < loop.size(); ++i) {
    const IntPoint& a = loop[i];
    const IntPoint& b = loop[(i + 1) % loop.size()];
    double ax = from_clip(a.x());
    double ay = from_clip(a.y());
    double bx = from_clip(b.x());
    double by = from_clip(b.y());
    bool over_tab = false;
    if (z < tab_top_z - CNC_EPS && !tabs.empty()) {
      double mx = 0.5 * (ax + bx);
      double my = 0.5 * (ay + by);
      for (const auto& tab : tabs) {
        if (std::hypot(mx - tab.x, my - tab.y) <= tab.width * 0.5) {
          over_tab = true;
          break;
        }
      }
    }
    if (over_tab) {
      if (cz < tab_top_z - CNC_EPS) {
        out.push_back({cx, cy, cz, cx, cy, tab_top_z, CNC_ROLE_LEAD, plunge_feed, op_idx, tool_num});
        cz = tab_top_z;
      }
      out.push_back({ax, ay, tab_top_z, bx, by, tab_top_z, CNC_ROLE_LEAD, feed, op_idx, tool_num});
      out.push_back({bx, by, tab_top_z, bx, by, z, CNC_ROLE_PLUNGE, plunge_feed, op_idx, tool_num});
      cz = z;
    } else {
      out.push_back({ax, ay, z, bx, by, z, CNC_ROLE_CUT, feed, op_idx, tool_num});
    }
    cx = bx;
    cy = by;
  }
  if (has_lead_geom) {
    // Tangent quarter-circle arc lead-out from (sx, sy, z) into air
    constexpr int LEAD_SEGS = 6;
    double px = cx;
    double py = cy;
    for (int k = 1; k <= LEAD_SEGS; ++k) {
      double ang = (static_cast<double>(k) / static_cast<double>(LEAD_SEGS)) * (M_PI * 0.5);
      double ax = acx + (-nx * std::cos(ang) + tx * std::sin(ang)) * lead_radius;
      double ay = acy + (-ny * std::cos(ang) + ty * std::sin(ang)) * lead_radius;
      out.push_back({px, py, z, ax, ay, z, CNC_ROLE_LEAD, feed, op_idx, tool_num});
      px = ax;
      py = ay;
    }
    cx = px;
    cy = py;
  }
}

void generate_facing(const CncOp& op, const CncTool& tool, const CncBox& stock_wcs,
                     double clearance_z, double retract_z, int op_idx,
                     std::vector<CncMotion>& out) {
  double r = tool.diameter * 0.5;
  double x_min = stock_wcs.min[0] - r * 0.5;
  double x_max = stock_wcs.max[0] + r * 0.5;
  double y_min = stock_wcs.min[1] + r * 0.5;
  double y_max = stock_wcs.max[1] - r * 0.5;
  if (y_min > y_max) {
    y_min = 0.5 * (stock_wcs.min[1] + stock_wcs.max[1]);
    y_max = y_min;
  }
  double step = std::max(0.1, op.stepover);
  auto zs = build_z_levels(op.topHeight, op.bottomHeight, op.stepdown);
  double cx = 0, cy = 0, cz = clearance_z;
  bool has_pos = false;
  for (double z : zs) {
    bool forward = true;
    double y = y_min;
    while (y <= y_max + CNC_EPS) {
      double sx = x_min;
      double ex = x_max;
      if (!forward) {
        sx = x_max;
        ex = x_min;
      }
      add_transfer(out, cx, cy, cz, has_pos, sx, y, z, clearance_z, retract_z, op.plunge, op_idx, tool.number);
      out.push_back({sx, y, z, ex, y, z, CNC_ROLE_CUT, op.feed, op_idx, tool.number});
      cx = ex;
      cy = y;
      forward = !forward;
      if (y >= y_max - CNC_EPS) break;
      y += step;
      if (y > y_max) y = y_max;
    }
  }
  if (has_pos && cz < clearance_z - CNC_EPS) {
    out.push_back({cx, cy, cz, cx, cy, clearance_z, CNC_ROLE_TRAVEL, 0.0, op_idx, tool.number});
  }
}

void enforce_loop_winding(Paths& loops, bool want_cw) {
  for (auto& lp : loops) {
    if (lp.size() < 3) continue;
    double signed_area = 0.0;
    for (size_t i = 0; i < lp.size(); ++i) {
      const IntPoint& a = lp[i];
      const IntPoint& b = lp[(i + 1) % lp.size()];
      signed_area += from_clip(a.x()) * from_clip(b.y()) - from_clip(b.x()) * from_clip(a.y());
    }
    bool is_cw = (signed_area < 0.0);
    if (is_cw != want_cw) {
      std::reverse(lp.begin(), lp.end());
    }
  }
}

void generate_profile(const CncOp& op, const CncTool& tool, const Paths& region,
                      const CncBox& stock_wcs, double clearance_z, double retract_z,
                      int op_idx, std::vector<CncMotion>& out, std::vector<CncDiag>& diags) {
  if (region.empty()) {
    diags.push_back({"CNC_INVALID_REGION", op.id, "Profile operation has no valid contour region", true});
    return;
  }
  double offset_mm = tool.diameter * 0.5 + op.radialAllowance;
  if (op.side == "inside") offset_mm = -offset_mm;
  else if (op.side == "on") offset_mm = 0.0;

  Paths loops = region;
  if (std::abs(offset_mm) > CNC_EPS) {
    ClipperOffset co;
    co.AddPaths(region, jtRound, etClosedPolygon);
    co.Execute(loops, offset_mm * CNC_CLIP_SCALE);
  }
  if (loops.empty()) {
    diags.push_back({"CNC_UNREACHABLE_REGION", op.id, "Profile offset produced no reachable loops", true});
    return;
  }

  // CONT-05 / CONT-06: Enforce climb vs conventional or explicit CW winding
  bool want_cw = false;
  if (op.side == "inside") {
    want_cw = (op.cutMode == "conventional");
  } else {
    want_cw = (op.cutMode != "conventional");
  }
  if (op.direction == "cw") {
    want_cw = true;
  }
  enforce_loop_winding(loops, want_cw);

  double lead_air_sign = 1.0;
  if (op.side == "inside") {
    if (want_cw) lead_air_sign = -1.0;
  } else {
    if (!want_cw) lead_air_sign = -1.0;
  }

  std::vector<CncTab> active_tabs = op.tabs;
  if (active_tabs.empty() && op.autoTabCount > 0 && !loops.empty()) {
    // Place evenly spaced holding tabs along the longest profile loop
    size_t best_idx = 0;
    double best_perim = 0.0;
    for (size_t li = 0; li < loops.size(); ++li) {
      double perim = 0.0;
      const Path& lp = loops[li];
      for (size_t i = 0; i < lp.size(); ++i) {
        const IntPoint& a = lp[i];
        const IntPoint& b = lp[(i + 1) % lp.size()];
        perim += std::hypot(from_clip(b.x() - a.x()), from_clip(b.y() - a.y()));
      }
      if (perim > best_perim) { best_perim = perim; best_idx = li; }
    }
    if (best_perim > CNC_EPS) {
      const Path& lp = loops[best_idx];
      int n_tabs = std::min(16, op.autoTabCount);
      for (int ti = 0; ti < n_tabs; ++ti) {
        double target = best_perim * (static_cast<double>(ti) + 0.5) / static_cast<double>(n_tabs);
        double acc = 0.0;
        for (size_t i = 0; i < lp.size(); ++i) {
          const IntPoint& a = lp[i];
          const IntPoint& b = lp[(i + 1) % lp.size()];
          double ax = from_clip(a.x()), ay = from_clip(a.y());
          double bx = from_clip(b.x()), by = from_clip(b.y());
          double seg = std::hypot(bx - ax, by - ay);
          if (acc + seg >= target && seg > CNC_EPS) {
            double f = (target - acc) / seg;
            active_tabs.push_back({ax + (bx - ax) * f, ay + (by - ay) * f, op.autoTabWidth, op.autoTabHeight});
            break;
          }
          acc += seg;
        }
      }
    }
  }

  double tab_top_z = op.bottomHeight;
  if (!active_tabs.empty()) tab_top_z = op.bottomHeight + active_tabs[0].height;
  auto zs = build_z_levels(op.topHeight, op.bottomHeight, op.stepdown);
  double cx = 0, cy = 0, cz = clearance_z;
  bool has_pos = false;
  double prev_z = op.topHeight;
  for (double z : zs) {
    for (const auto& loop : loops) {
      emit_closed_loop(out, loop, z, cx, cy, cz, has_pos, clearance_z, retract_z,
                       op.feed, op.plunge, op_idx, tool.number, active_tabs, tab_top_z,
                       op.entryMode, tool.diameter, prev_z + 0.5,
                       op.leadRadius, lead_air_sign);
    }
    prev_z = z;
  }
  if (op.finishPass) {
    double finish_offset_mm = tool.diameter * 0.5;
    if (op.side == "inside") finish_offset_mm = -finish_offset_mm;
    else if (op.side == "on") finish_offset_mm = 0.0;
    Paths finish_loops = region;
    if (std::abs(finish_offset_mm) > CNC_EPS) {
      ClipperOffset co;
      co.AddPaths(region, jtRound, etClosedPolygon);
      co.Execute(finish_loops, finish_offset_mm * CNC_CLIP_SCALE);
    }
    enforce_loop_winding(finish_loops, want_cw);
    for (const auto& loop : finish_loops) {
      emit_closed_loop(out, loop, op.bottomHeight, cx, cy, cz, has_pos, clearance_z, retract_z,
                       op.feed, op.plunge, op_idx, tool.number, active_tabs, tab_top_z,
                       op.entryMode, tool.diameter, op.bottomHeight + 0.5,
                       op.leadRadius, lead_air_sign);
    }
  }
  if (has_pos && cz < clearance_z - CNC_EPS) {
    out.push_back({cx, cy, cz, cx, cy, clearance_z, CNC_ROLE_TRAVEL, 0.0, op_idx, tool.number});
  }
}

void generate_pocket(const CncOp& op, const CncTool& tool, const Paths& region,
                     double clearance_z, double retract_z, int op_idx,
                     std::vector<CncMotion>& out, std::vector<CncDiag>& diags) {
  if (region.empty()) {
    diags.push_back({"CNC_INVALID_REGION", op.id, "Pocket operation has no boundary loops", true});
    return;
  }
  double initial_inset = -(tool.diameter * 0.5 + op.radialAllowance);
  double stepover = std::max(0.1, op.stepover);

  Paths first_ring;
  {
    ClipperOffset co;
    co.AddPaths(region, jtRound, etClosedPolygon);
    co.Execute(first_ring, initial_inset * CNC_CLIP_SCALE);
  }
  if (first_ring.empty()) {
    diags.push_back({"CNC_UNREACHABLE_REGION", op.id, "Tool too large for pocket region", true});
    return;
  }

  std::vector<Paths> rings;
  rings.push_back(first_ring);
  if (op.pattern != "zigzag") {
    Paths cur = first_ring;
    for (int iter = 0; iter < 512; ++iter) {
      Paths next_ring;
      ClipperOffset co;
      co.AddPaths(cur, jtRound, etClosedPolygon);
      co.Execute(next_ring, -stepover * CNC_CLIP_SCALE);
      if (next_ring.empty()) break;
      rings.push_back(next_ring);
      cur = next_ring;
    }
  }

  auto zs = build_z_levels(op.topHeight, op.bottomHeight, op.stepdown);
  double cx = 0, cy = 0, cz = clearance_z;
  bool has_pos = false;
  std::vector<CncTab> no_tabs;
  for (double z : zs) {
    if (op.pattern == "zigzag") {
      IntRect bounds;
      bounds.left = 1LL << 60;
      bounds.bottom = 1LL << 60;
      bounds.right = -(1LL << 60);
      bounds.top = -(1LL << 60);
      for (const auto& p : first_ring) {
        for (const auto& pt : p) {
          if (pt.x() < bounds.left) bounds.left = pt.x();
          if (pt.x() > bounds.right) bounds.right = pt.x();
          if (pt.y() < bounds.bottom) bounds.bottom = pt.y();
          if (pt.y() > bounds.top) bounds.top = pt.y();
        }
      }
      double y = from_clip(bounds.bottom);
      double y_end = from_clip(bounds.top);
      bool forward = true;
      while (y <= y_end + CNC_EPS) {
        Path scan_line;
        scan_line.push_back(IntPoint(bounds.left, to_clip(y)));
        scan_line.push_back(IntPoint(bounds.right, to_clip(y)));
        Clipper cl;
        cl.AddPath(scan_line, ptSubject, false);
        cl.AddPaths(first_ring, ptClip, true);
        PolyTree pt;
        cl.Execute(ctIntersection, pt, pftNonZero, pftNonZero);
        Paths segs;
        OpenPathsFromPolyTree(pt, segs);
        for (const auto& seg : segs) {
          if (seg.size() < 2) continue;
          size_t idx0 = 0;
          size_t idx1 = seg.size() - 1;
          if (!forward) {
            idx0 = seg.size() - 1;
            idx1 = 0;
          }
          double x0 = from_clip(seg[idx0].x());
          double y0 = from_clip(seg[idx0].y());
          double x1 = from_clip(seg[idx1].x());
          double y1 = from_clip(seg[idx1].y());
          add_transfer(out, cx, cy, cz, has_pos, x0, y0, z, clearance_z, retract_z, op.plunge, op_idx, tool.number);
          out.push_back({x0, y0, z, x1, y1, z, CNC_ROLE_CUT, op.feed, op_idx, tool.number});
          cx = x1;
          cy = y1;
        }
        forward = !forward;
        if (y >= y_end - CNC_EPS) break;
        y += stepover;
        if (y > y_end) y = y_end;
      }
    } else {
      double prev_z = op.topHeight;
      if (z < op.topHeight) prev_z = std::min(op.topHeight, z + op.stepdown);
      for (const auto& ring : rings) {
        for (const auto& loop : ring) {
          emit_closed_loop(out, loop, z, cx, cy, cz, has_pos, clearance_z, retract_z,
                           op.feed, op.plunge, op_idx, tool.number, no_tabs, op.bottomHeight,
                           op.entryMode, tool.diameter, prev_z + 0.5);
        }
      }
    }
  }
  if (has_pos && cz < clearance_z - CNC_EPS) {
    out.push_back({cx, cy, cz, cx, cy, clearance_z, CNC_ROLE_TRAVEL, 0.0, op_idx, tool.number});
  }
}

void generate_drill(const CncOp& op, const CncTool& tool,
                    double clearance_z, double retract_z, int op_idx,
                    std::vector<CncMotion>& out, std::vector<CncDiag>& diags) {
  if (op.holes.empty()) {
    diags.push_back({"CNC_INVALID_REGION", op.id, "Drill operation requires explicit XY hole centres", true});
    return;
  }
  double cx = 0, cy = 0, cz = clearance_z;
  bool has_pos = false;
  for (const auto& hole : op.holes) {
    if (!has_pos) {
      out.push_back({hole.x, hole.y, clearance_z, hole.x, hole.y, clearance_z, CNC_ROLE_TRAVEL, 0.0, op_idx, tool.number});
      has_pos = true;
    } else {
      out.push_back({cx, cy, cz, hole.x, hole.y, clearance_z, CNC_ROLE_TRAVEL, 0.0, op_idx, tool.number});
    }
    cx = hole.x;
    cy = hole.y;
    cz = clearance_z;
    if (retract_z < clearance_z - CNC_EPS) {
      out.push_back({cx, cy, cz, cx, cy, retract_z, CNC_ROLE_TRAVEL, 0.0, op_idx, tool.number});
      cz = retract_z;
    }
    if (op.peckDepth > CNC_EPS) {
      double d = op.topHeight;
      while (d > op.bottomHeight + CNC_EPS) {
        double next_d = d - op.peckDepth;
        if (next_d < op.bottomHeight) next_d = op.bottomHeight;
        out.push_back({cx, cy, cz, cx, cy, next_d, CNC_ROLE_PLUNGE, op.plunge, op_idx, tool.number});
        out.push_back({cx, cy, next_d, cx, cy, retract_z, CNC_ROLE_TRAVEL, 0.0, op_idx, tool.number});
        cz = retract_z;
        d = next_d;
      }
    } else {
      out.push_back({cx, cy, cz, cx, cy, op.bottomHeight, CNC_ROLE_PLUNGE, op.plunge, op_idx, tool.number});
      out.push_back({cx, cy, op.bottomHeight, cx, cy, retract_z, CNC_ROLE_TRAVEL, 0.0, op_idx, tool.number});
      cz = retract_z;
    }
    out.push_back({cx, cy, cz, cx, cy, clearance_z, CNC_ROLE_TRAVEL, 0.0, op_idx, tool.number});
    cz = clearance_z;
  }
}

// ---- OpenCAMLib 3D CAM (rough3d, finishRaster, finishWaterline) --------------------------------
std::shared_ptr<ocl::STLSurf> build_ocl_surf(const std::vector<Triangle>& tris, const double wcs_origin[3]) {
  auto surf = std::make_shared<ocl::STLSurf>();
  for (const auto& t : tris) {
    ocl::Point p0(t.vertices[0].x - wcs_origin[0], t.vertices[0].y - wcs_origin[1], t.vertices[0].z - wcs_origin[2]);
    ocl::Point p1(t.vertices[1].x - wcs_origin[0], t.vertices[1].y - wcs_origin[1], t.vertices[1].z - wcs_origin[2]);
    ocl::Point p2(t.vertices[2].x - wcs_origin[0], t.vertices[2].y - wcs_origin[1], t.vertices[2].z - wcs_origin[2]);
    surf->addTriangle(ocl::Triangle(p0, p1, p2));
  }
  return surf;
}

std::unique_ptr<ocl::MillingCutter> make_ocl_cutter(const CncTool& tool, double radial_allowance) {
  double d = tool.diameter + 2.0 * radial_allowance;
  double len = tool.fluteLength + radial_allowance;
  if (tool.type == "flat") {
    return std::unique_ptr<ocl::MillingCutter>(new ocl::CylCutter(d, len));
  }
  if (tool.type == "ball") {
    return std::unique_ptr<ocl::MillingCutter>(new ocl::BallCutter(d, len));
  }
  if (tool.type == "bull") {
    double cr = tool.cornerRadius + radial_allowance;
    if (cr * 2.0 >= d) cr = d * 0.49;
    return std::unique_ptr<ocl::MillingCutter>(new ocl::BullCutter(d, cr, len));
  }
  if (tool.type == "vbit") {
    double half_rad = tool.vAngle * M_PI / 360.0;
    return std::unique_ptr<ocl::MillingCutter>(new ocl::ConeCutter(d, half_rad, len));
  }
  return nullptr;
}

void run_waterline_at_z(const ocl::STLSurf& surf, const ocl::MillingCutter& cutter,
                        double z, double sampling, Paths& out_loops) {
  ocl::Waterline wl;
  wl.setSTL(surf);
  wl.setCutter(&cutter);
  wl.setZ(z);
  wl.setSampling(sampling);
  wl.run();
  auto loops = wl.getLoops();
  for (const auto& loop : loops) {
    if (loop.size() < 3) continue;
    Path p;
    p.reserve(loop.size());
    for (const auto& pt : loop) {
      p.push_back(IntPoint(to_clip(pt.x), to_clip(pt.y)));
    }
    out_loops.push_back(p);
  }
}

void generate_rough3d(const CncOp& op, const CncTool& tool, const ocl::STLSurf& surf,
                      const CncBox& stock_wcs, double clearance_z, double retract_z,
                      int op_idx, std::vector<CncMotion>& out, std::vector<CncDiag>& diags) {
  auto cutter = make_ocl_cutter(tool, op.radialAllowance);
  if (!cutter) {
    diags.push_back({"CNC_TOOL_MISSING", op.id, "Unsupported tool type for 3D roughing", true});
    return;
  }
  auto zs = build_z_levels(op.topHeight, op.bottomHeight, op.stepdown);
  double sampling = std::max(0.05, std::min(0.5, op.tolerance * 5.0));
  double stepover = std::max(0.1, op.stepover);
  // Air-cut reduction: clamp clearing box to model XY bbox + tool margin, intersected with stock_wcs
  double pad = tool.diameter * 0.75 + op.radialAllowance;
  double rx0 = std::max(stock_wcs.min[0], surf.bb.minpt.x - pad);
  double ry0 = std::max(stock_wcs.min[1], surf.bb.minpt.y - pad);
  double rx1 = std::min(stock_wcs.max[0], surf.bb.maxpt.x + pad);
  double ry1 = std::min(stock_wcs.max[1], surf.bb.maxpt.y + pad);
  Path stock_rect = make_rect_path(rx0, ry0, rx1, ry1);

  std::vector<Paths> protected_by_z(zs.size());
#ifdef __EMSCRIPTEN_PTHREADS__
  unsigned int n_threads = std::min<unsigned int>(4, std::max<unsigned int>(1, std::thread::hardware_concurrency()));
  if (n_threads > 1 && zs.size() > 1) {
    std::vector<std::thread> workers;
    for (unsigned int t = 0; t < n_threads; ++t) {
      workers.emplace_back([&, t]() {
        auto local_cutter = make_ocl_cutter(tool, op.radialAllowance);
        for (size_t zi = t; zi < zs.size(); zi += n_threads) {
          run_waterline_at_z(surf, *local_cutter, zs[zi] - op.axialAllowance, sampling, protected_by_z[zi]);
        }
      });
    }
    for (auto& w : workers) w.join();
  } else {
    for (size_t zi = 0; zi < zs.size(); ++zi) {
      run_waterline_at_z(surf, *cutter, zs[zi] - op.axialAllowance, sampling, protected_by_z[zi]);
    }
  }
#else
  for (size_t zi = 0; zi < zs.size(); ++zi) {
    run_waterline_at_z(surf, *cutter, zs[zi] - op.axialAllowance, sampling, protected_by_z[zi]);
  }
#endif

  double cx = 0, cy = 0, cz = clearance_z;
  bool has_pos = false;
  std::vector<CncTab> no_tabs;
  for (size_t zi = 0; zi < zs.size(); ++zi) {
    double z = zs[zi];
    Paths clear_region;
    Clipper cl;
    cl.AddPath(stock_rect, ptSubject, true);
    if (!protected_by_z[zi].empty()) cl.AddPaths(protected_by_z[zi], ptClip, true);
    cl.Execute(ctDifference, clear_region, pftNonZero, pftNonZero);
    if (clear_region.empty()) continue;

    Paths cur = clear_region;
    for (int iter = 0; iter < 256; ++iter) {
      for (const auto& loop : cur) {
        emit_closed_loop(out, loop, z, cx, cy, cz, has_pos, clearance_z, retract_z,
                         op.feed, op.plunge, op_idx, tool.number, no_tabs, op.bottomHeight);
      }
      Paths next_ring;
      ClipperOffset co;
      co.AddPaths(cur, jtRound, etClosedPolygon);
      co.Execute(next_ring, -stepover * CNC_CLIP_SCALE);
      if (next_ring.empty()) break;
      cur = next_ring;
    }
  }
  if (has_pos && cz < clearance_z - CNC_EPS) {
    out.push_back({cx, cy, cz, cx, cy, clearance_z, CNC_ROLE_TRAVEL, 0.0, op_idx, tool.number});
  }
}

void generate_finish_raster(const CncOp& op, const CncTool& tool, const ocl::STLSurf& surf,
                            const CncBox& stock_wcs, double clearance_z, double retract_z,
                            int op_idx, std::vector<CncMotion>& out, std::vector<CncDiag>& diags) {
  auto cutter = make_ocl_cutter(tool, op.radialAllowance);
  if (!cutter) {
    diags.push_back({"CNC_TOOL_MISSING", op.id, "Unsupported tool type for 3D raster finishing", true});
    return;
  }
  double stepover = std::max(0.05, op.stepover);
  double sample_step = std::max(0.05, std::min(0.5, op.tolerance * 5.0));
  double x_min = stock_wcs.min[0];
  double x_max = stock_wcs.max[0];
  double y_min = stock_wcs.min[1];
  double y_max = stock_wcs.max[1];

  std::vector<double> ys;
  for (double y = y_min; y <= y_max + CNC_EPS; y += stepover) {
    ys.push_back(std::min(y, y_max));
    if (y >= y_max - CNC_EPS) break;
  }
  std::vector<std::vector<ocl::CLPoint>> rows(ys.size());

  auto run_row = [&](size_t ri, const ocl::MillingCutter& c) {
    ocl::BatchDropCutter bdc;
    bdc.setSTL(surf);
    bdc.setCutter(&c);
    double y = ys[ri];
    for (double x = x_min; x <= x_max + CNC_EPS; x += sample_step) {
      ocl::CLPoint clpt(std::min(x, x_max), y, op.bottomHeight);
      bdc.appendPoint(clpt);
      if (x >= x_max - CNC_EPS) break;
    }
    bdc.run();
    rows[ri] = bdc.getCLPoints();
  };

#ifdef __EMSCRIPTEN_PTHREADS__
  unsigned int n_threads = std::min<unsigned int>(4, std::max<unsigned int>(1, std::thread::hardware_concurrency()));
  if (n_threads > 1 && rows.size() > 1) {
    std::vector<std::thread> workers;
    for (unsigned int t = 0; t < n_threads; ++t) {
      workers.emplace_back([&, t]() {
        auto local_cutter = make_ocl_cutter(tool, op.radialAllowance);
        for (size_t ri = t; ri < rows.size(); ri += n_threads) run_row(ri, *local_cutter);
      });
    }
    for (auto& w : workers) w.join();
  } else {
    for (size_t ri = 0; ri < rows.size(); ++ri) run_row(ri, *cutter);
  }
#else
  for (size_t ri = 0; ri < rows.size(); ++ri) run_row(ri, *cutter);
#endif

  double cx = 0, cy = 0, cz = clearance_z;
  bool has_pos = false;
  for (size_t ri = 0; ri < rows.size(); ++ri) {
    auto& pts = rows[ri];
    if (pts.empty()) continue;
    bool reverse_row = (ri % 2) == 1;
    if (reverse_row) std::reverse(pts.begin(), pts.end());
    double z0 = std::max(op.bottomHeight, std::min(op.topHeight, pts[0].z));
    add_transfer(out, cx, cy, cz, has_pos, pts[0].x, pts[0].y, z0, clearance_z, retract_z, op.plunge, op_idx, tool.number);
    for (size_t pi = 1; pi < pts.size(); ++pi) {
      double z1 = std::max(op.bottomHeight, std::min(op.topHeight, pts[pi].z));
      out.push_back({cx, cy, cz, pts[pi].x, pts[pi].y, z1, CNC_ROLE_CUT, op.feed, op_idx, tool.number});
      cx = pts[pi].x;
      cy = pts[pi].y;
      cz = z1;
    }
  }
  if (has_pos && cz < clearance_z - CNC_EPS) {
    out.push_back({cx, cy, cz, cx, cy, clearance_z, CNC_ROLE_TRAVEL, 0.0, op_idx, tool.number});
  }
}

void generate_finish_waterline(const CncOp& op, const CncTool& tool, const ocl::STLSurf& surf,
                               double clearance_z, double retract_z,
                               int op_idx, std::vector<CncMotion>& out, std::vector<CncDiag>& diags) {
  auto cutter = make_ocl_cutter(tool, op.radialAllowance);
  if (!cutter) {
    diags.push_back({"CNC_TOOL_MISSING", op.id, "Unsupported tool type for waterline finishing", true});
    return;
  }
  auto zs = build_z_levels(op.topHeight, op.bottomHeight, op.stepdown);
  double sampling = std::max(0.05, std::min(0.5, op.tolerance * 5.0));
  std::vector<Paths> loops_by_z(zs.size());

#ifdef __EMSCRIPTEN_PTHREADS__
  unsigned int n_threads = std::min<unsigned int>(4, std::max<unsigned int>(1, std::thread::hardware_concurrency()));
  if (n_threads > 1 && zs.size() > 1) {
    std::vector<std::thread> workers;
    for (unsigned int t = 0; t < n_threads; ++t) {
      workers.emplace_back([&, t]() {
        auto local_cutter = make_ocl_cutter(tool, op.radialAllowance);
        for (size_t zi = t; zi < zs.size(); zi += n_threads) {
          run_waterline_at_z(surf, *local_cutter, zs[zi], sampling, loops_by_z[zi]);
        }
      });
    }
    for (auto& w : workers) w.join();
  } else {
    for (size_t zi = 0; zi < zs.size(); ++zi) {
      run_waterline_at_z(surf, *cutter, zs[zi], sampling, loops_by_z[zi]);
    }
  }
#else
  for (size_t zi = 0; zi < zs.size(); ++zi) {
    run_waterline_at_z(surf, *cutter, zs[zi], sampling, loops_by_z[zi]);
  }
#endif

  double cx = 0, cy = 0, cz = clearance_z;
  bool has_pos = false;
  std::vector<CncTab> no_tabs;
  for (size_t zi = 0; zi < zs.size(); ++zi) {
    for (const auto& loop : loops_by_z[zi]) {
      emit_closed_loop(out, loop, zs[zi], cx, cy, cz, has_pos, clearance_z, retract_z,
                       op.feed, op.plunge, op_idx, tool.number, no_tabs, op.bottomHeight);
    }
  }
  if (has_pos && cz < clearance_z - CNC_EPS) {
    out.push_back({cx, cy, cz, cx, cy, clearance_z, CNC_ROLE_TRAVEL, 0.0, op_idx, tool.number});
  }
}

// ---- Safety validator --------------------------------------------------------------------------
void validate_motions(const std::vector<CncMotion>& motions,
                      const CncOp& op,
                      const CncTool& tool,
                      const CncBox& stock_wcs,
                      const CncBox& mesh_wcs,
                      const std::vector<CncBox>& fixtures_wcs,
                      double clearance_z,
                      double sacrificial_depth,
                      const CncBox& travel_mcs,
                      bool has_wcs_offset,
                      const double wcs_offset[3],
                      std::vector<CncDiag>& diags) {
  double r = tool.diameter * 0.5;
  double cut_depth = stock_wcs.max[2] - op.bottomHeight;
  if (cut_depth > tool.fluteLength + 1e-4) {
    diags.push_back({"CNC_DEPTH_EXCEEDS_FLUTE", op.id, "Cut depth exceeds tool flute length", true});
  }
  if (op.type == "profile" && op.bottomHeight <= stock_wcs.min[2] + 0.05) {
    if (op.tabs.empty() && op.autoTabCount <= 0 && fixtures_wcs.empty()) {
      diags.push_back({"CNC_WORKHOLDING_UNVERIFIED", op.id,
                       "Through-cut without holding tabs or fixture clamps", false});
    }
    if (sacrificial_depth <= 0.0) {
      diags.push_back({"CNC_SPOILBOARD_UNVERIFIED", op.id,
                       "Through-cut reaches stock bottom without sacrificial spoilboard allowance", false});
    }
  }
  if (!tool.centerCutting && op.entryMode == "plunge" && !motions.empty()) {
    diags.push_back({"CNC_NON_CENTER_PLUNGE", op.id,
                     "Non-center-cutting tool cannot plunge directly into stock; use ramp or helix entry", true});
  }
  double min_allowed_z = stock_wcs.min[2] - sacrificial_depth - 1e-4;
  bool holder_emitted = false;
  bool shank_emitted = false;
  bool gouge_emitted = false;
  bool is_3d_op = (op.type == "rough3d" || op.type == "finishRaster" || op.type == "finishWaterline");
  for (const auto& m : motions) {
    if (!std::isfinite(m.x0) || !std::isfinite(m.y0) || !std::isfinite(m.z0) ||
        !std::isfinite(m.x1) || !std::isfinite(m.y1) || !std::isfinite(m.z1)) {
      diags.push_back({"CNC_UNSUPPORTED_COMMAND", op.id, "Non-finite motion coordinate", true});
      return;
    }
    if (m.role != CNC_ROLE_TRAVEL) {
      if (m.z0 < min_allowed_z || m.z1 < min_allowed_z) {
        diags.push_back({"CNC_GOUGE", op.id, "Cutting motion exceeds declared sacrificial depth below stock", true});
        return;
      }
      double seg_low_z = std::min(m.z0, m.z1);
      if (!holder_emitted && seg_low_z + tool.exposedLength < stock_wcs.max[2] - 1e-4) {
        diags.push_back({"CNC_HOLDER_COLLISION", op.id, "Tool holder collides with stock top", true});
        holder_emitted = true;
      }
      if (!shank_emitted && seg_low_z < stock_wcs.max[2] - tool.fluteLength - 1e-4 && tool.shankDiameter > tool.diameter + 0.05) {
        diags.push_back({"CNC_SHANK_COLLISION", op.id, "Oversized tool shank collides with cut wall below flute length", true});
        shank_emitted = true;
      }
      if (!gouge_emitted && is_3d_op && op.axialAllowance >= 0.0) {
        double gouge_limit = mesh_wcs.min[2] - op.tolerance - 0.1;
        bool p0_in = (m.x0 >= mesh_wcs.min[0] && m.x0 <= mesh_wcs.max[0] && m.y0 >= mesh_wcs.min[1] && m.y0 <= mesh_wcs.max[1]);
        bool p1_in = (m.x1 >= mesh_wcs.min[0] && m.x1 <= mesh_wcs.max[0] && m.y1 >= mesh_wcs.min[1] && m.y1 <= mesh_wcs.max[1]);
        if ((p0_in && m.z0 < gouge_limit) || (p1_in && m.z1 < gouge_limit)) {
          diags.push_back({"CNC_GOUGE_DETECTED", op.id, "3D cutting motion gouges below mesh minimum Z", true});
          gouge_emitted = true;
        }
      }
    }
    if (m.role == CNC_ROLE_TRAVEL) {
      double dx = std::abs(m.x1 - m.x0);
      double dy = std::abs(m.y1 - m.y0);
      if ((dx > CNC_EPS || dy > CNC_EPS) && (m.z0 < stock_wcs.max[2] + 1e-4 || m.z1 < stock_wcs.max[2] + 1e-4)) {
        diags.push_back({"CNC_UNSAFE_TRANSFER", op.id, "Lateral rapid transfer below stock top", true});
        return;
      }
    }
    double seg_min_x = std::min(m.x0, m.x1) - r;
    double seg_max_x = std::max(m.x0, m.x1) + r;
    double seg_min_y = std::min(m.y0, m.y1) - r;
    double seg_max_y = std::max(m.y0, m.y1) + r;
    double seg_min_z = std::min(m.z0, m.z1);
    double seg_max_z = std::max(m.z0, m.z1);
    for (const auto& fx : fixtures_wcs) {
      bool ox = seg_max_x > fx.min[0] + 1e-4 && seg_min_x < fx.max[0] - 1e-4;
      bool oy = seg_max_y > fx.min[1] + 1e-4 && seg_min_y < fx.max[1] - 1e-4;
      bool oz = seg_max_z > fx.min[2] + 1e-4 && seg_min_z < fx.max[2] - 1e-4;
      if (ox && oy && oz) {
        diags.push_back({"CNC_FIXTURE_COLLISION", op.id, "Swept tool motion intersects fixture exclusion box", true});
        return;
      }
    }
    if (has_wcs_offset) {
      double mx0 = m.x0 + wcs_offset[0];
      double my0 = m.y0 + wcs_offset[1];
      double mz0 = m.z0 + wcs_offset[2];
      double mx1 = m.x1 + wcs_offset[0];
      double my1 = m.y1 + wcs_offset[1];
      double mz1 = m.z1 + wcs_offset[2];
      if (mx0 < travel_mcs.min[0] - 1e-4 || mx0 > travel_mcs.max[0] + 1e-4 ||
          mx1 < travel_mcs.min[0] - 1e-4 || mx1 > travel_mcs.max[0] + 1e-4 ||
          my0 < travel_mcs.min[1] - 1e-4 || my0 > travel_mcs.max[1] + 1e-4 ||
          my1 < travel_mcs.min[1] - 1e-4 || my1 > travel_mcs.max[1] + 1e-4 ||
          mz0 < travel_mcs.min[2] - 1e-4 || mz0 > travel_mcs.max[2] + 1e-4 ||
          mz1 < travel_mcs.min[2] - 1e-4 || mz1 > travel_mcs.max[2] + 1e-4) {
        diags.push_back({"CNC_OUT_OF_ENVELOPE", op.id, "Swept motion exceeds machine travel limits", true});
        return;
      }
    }
  }
  if (clearance_z <= stock_wcs.max[2] + CNC_EPS) {
    diags.push_back({"CNC_UNSAFE_TRANSFER", op.id, "Clearance height must exceed stock top", true});
  }
}

// ---- Post-processor ----------------------------------------------------------------------------
std::string format_nc_program(const std::vector<const std::vector<CncMotion>*>& op_motions,
                              const std::vector<int>& op_indices,
                              const std::vector<CncOp>& ops,
                              const std::map<std::string, CncTool>& tools_by_id,
                              const std::string& dialect,
                              bool supports_m6,
                              double spindle_dwell,
                              const std::string& start_gcode,
                              const std::string& end_gcode) {
  std::ostringstream os;
  os.setf(std::ios::fixed);
  os.precision(3);
  if (dialect == "grblhal") os << "(Dialect: grblHAL)\n";
  os << "G21\nG90\nG17\nG94\nG54\n";
  if (!start_gcode.empty()) os << start_gcode << "\n";

  int last_tool = -1;
  double last_rpm = -1.0;
  for (size_t i = 0; i < op_motions.size(); ++i) {
    int op_idx = op_indices[i];
    const CncOp& op = ops[op_idx];
    auto tit = tools_by_id.find(op.toolId);
    int tool_num = 1;
    if (tit != tools_by_id.end()) tool_num = tit->second.number;

    os << "; OP " << op_idx << " " << op.type << "\n";
    if (tool_num != last_tool) {
      if (supports_m6) {
        os << "T" << tool_num << " M6\n";
        if (dialect == "linuxcnc") os << "G43 H" << tool_num << "\n";
      }
      last_tool = tool_num;
    }
    if (std::abs(op.rpm - last_rpm) > 1.0) {
      os << "M3 S" << static_cast<int>(std::llround(op.rpm)) << "\n";
      if (spindle_dwell > 0.0) os << "G4 P" << spindle_dwell << "\n";
      last_rpm = op.rpm;
    }

    int last_mode = -1;
    double last_feed = -1.0;
    for (const auto& m : *op_motions[i]) {
      int mode = 1;
      if (m.role == CNC_ROLE_TRAVEL) mode = 0;
      if (mode != last_mode) {
        if (mode == 0) os << "G0";
        else os << "G1";
        last_mode = mode;
      } else {
        if (mode == 0) os << "G0";
        else os << "G1";
      }
      os << " X" << m.x1 << " Y" << m.y1 << " Z" << m.z1;
      if (mode == 1 && std::abs(m.feed - last_feed) > 0.1) {
        os << " F" << m.feed;
        last_feed = m.feed;
      }
      os << "\n";
    }
  }
  os << "M5\n";
  if (!end_gcode.empty()) os << end_gcode << "\n";
  os << "M30\n";
  return os.str();
}

}  // namespace

em::val slice_cnc(const em::val& stl_bytes,
                  const std::string& request_json,
                  const em::val& progress_cb) {
  em::val result = em::val::object();
  em::val diags_arr = em::val::array();

  // 1. Parse STL bytes
  unsigned int len = stl_bytes["length"].as<unsigned int>();
  std::vector<uint8_t> bytes(len);
  if (len > 0) {
    em::val mem_view = em::val(em::typed_memory_view(bytes.size(), bytes.data()));
    mem_view.call<void>("set", stl_bytes);
  }
  std::vector<Triangle> tris = parse_stl(bytes);
  CncBox mesh_box;
  std::vector<CncDiag> diags;
  if (!validate_mesh(tris, mesh_box)) {
    diags.push_back({"CNC_INVALID_MESH", "", "Mesh is empty or contains non-finite coordinates", true});
  }

  // 2. Parse JSON request
  JsonParser parser{request_json, 0};
  JVal req = parser.parse();
  const JVal* machine_v = req.get("machine");
  const JVal* setup_v = req.get("setup");
  const JVal* stock_v = req.get("stock");
  const JVal* tools_v = req.get("tools");
  const JVal* ops_v = req.get("ops");

  std::string dialect = "grbl";
  bool supports_m6 = false;
  double spindle_dwell = 1.5;
  std::string start_gcode;
  std::string end_gcode;
  CncBox travel_mcs{{0, 0, -100}, {300, 300, 0}};
  if (machine_v) {
    dialect = machine_v->str_or("dialect", "grbl");
    supports_m6 = machine_v->bool_or("supportsM6", dialect == "linuxcnc");
    spindle_dwell = machine_v->num_or("spindleDwellSeconds", 1.5);
    start_gcode = machine_v->str_or("startGcode", "");
    end_gcode = machine_v->str_or("endGcode", "");
    if (const JVal* tmin = machine_v->get("travelMin")) {
      if (tmin->is_arr() && tmin->arr.size() >= 3) {
        for (int i = 0; i < 3; ++i) travel_mcs.min[i] = tmin->arr[i].num;
      }
    }
    if (const JVal* tmax = machine_v->get("travelMax")) {
      if (tmax->is_arr() && tmax->arr.size() >= 3) {
        for (int i = 0; i < 3; ++i) travel_mcs.max[i] = tmax->arr[i].num;
      }
    }
  }

  double clearance_z = 10.0;
  double retract_z = 5.0;
  double feed_z = 2.0;
  double sacrificial_depth = 0.0;
  bool has_wcs_offset = false;
  double wcs_offset[3] = {0, 0, 0};
  std::vector<CncBox> fixtures_wcs;
  if (setup_v) {
    clearance_z = setup_v->num_or("clearanceHeight", 10.0);
    retract_z = setup_v->num_or("retractHeight", 5.0);
    feed_z = setup_v->num_or("feedHeight", 2.0);
    sacrificial_depth = setup_v->num_or("sacrificialDepth", 0.0);
    if (const JVal* woff = setup_v->get("wcsMcsOffset")) {
      if (woff->is_arr() && woff->arr.size() >= 3) {
        has_wcs_offset = true;
        for (int i = 0; i < 3; ++i) wcs_offset[i] = woff->arr[i].num;
      }
    }
    if (const JVal* fxs = setup_v->get("fixtures")) {
      if (fxs->is_arr()) {
        for (const auto& f : fxs->arr) {
          const JVal* fmin = f.get("min");
          const JVal* fmax = f.get("max");
          if (fmin && fmax && fmin->is_arr() && fmax->is_arr() && fmin->arr.size() >= 3 && fmax->arr.size() >= 3) {
            CncBox bx;
            for (int i = 0; i < 3; ++i) {
              bx.min[i] = fmin->arr[i].num;
              bx.max[i] = fmax->arr[i].num;
            }
            fixtures_wcs.push_back(bx);
          }
        }
      }
    }
  }

  double stock_margin = 2.0;
  if (setup_v) stock_margin = std::max(0.0, setup_v->num_or("stockMargin", 2.0));
  CncBox stock_setup{{mesh_box.min[0] - stock_margin, mesh_box.min[1] - stock_margin, mesh_box.min[2] - stock_margin},
                     {mesh_box.max[0] + stock_margin, mesh_box.max[1] + stock_margin, mesh_box.max[2] + stock_margin}};
  if (stock_v && stock_v->is_obj()) {
    if (const JVal* smin = stock_v->get("min")) {
      if (smin->is_arr() && smin->arr.size() >= 3) {
        for (int i = 0; i < 3; ++i) stock_setup.min[i] = smin->arr[i].num;
      }
    }
    if (const JVal* smax = stock_v->get("max")) {
      if (smax->is_arr() && smax->arr.size() >= 3) {
        for (int i = 0; i < 3; ++i) stock_setup.max[i] = smax->arr[i].num;
      }
    }
  }

  double wcs_origin[3] = {stock_setup.min[0], stock_setup.min[1], stock_setup.max[2]};
  bool explicit_wcs_origin = false;
  if (setup_v) {
    if (const JVal* wo = setup_v->get("wcsOrigin")) {
      if (wo->is_obj()) {
        wcs_origin[0] = wo->num_or("x", 0.0);
        wcs_origin[1] = wo->num_or("y", 0.0);
        wcs_origin[2] = wo->num_or("z", 0.0);
        explicit_wcs_origin = true;
      }
    }
    if (!explicit_wcs_origin) {
      std::string wxy = setup_v->str_or("wcsXY", "front-left");
      std::string wz = setup_v->str_or("wcsZFace", "top");
      double fx = 0.0;
      double fy = 0.0;
      if (wxy.find("center") != std::string::npos) {
        if (wxy == "center") { fx = 0.5; fy = 0.5; }
        else if (wxy == "front-center") { fx = 0.5; fy = 0.0; }
        else if (wxy == "back-center") { fx = 0.5; fy = 1.0; }
        else if (wxy == "center-left") { fx = 0.0; fy = 0.5; }
        else if (wxy == "center-right") { fx = 1.0; fy = 0.5; }
      } else {
        if (wxy.find("right") != std::string::npos) fx = 1.0;
        if (wxy.find("back") != std::string::npos) fy = 1.0;
      }
      wcs_origin[0] = stock_setup.min[0] + (stock_setup.max[0] - stock_setup.min[0]) * fx;
      wcs_origin[1] = stock_setup.min[1] + (stock_setup.max[1] - stock_setup.min[1]) * fy;
      if (wz == "bottom") wcs_origin[2] = stock_setup.min[2];
      else wcs_origin[2] = stock_setup.max[2];
    }
  }

  // Verify stock contains mesh
  for (int i = 0; i < 3; ++i) {
    if (mesh_box.min[i] < stock_setup.min[i] - 1e-4 || mesh_box.max[i] > stock_setup.max[i] + 1e-4) {
      diags.push_back({"CNC_STOCK_TOO_SMALL", "", "Stock bounds do not contain transformed mesh", true});
      break;
    }
  }

  CncBox stock_wcs;
  CncBox mesh_wcs;
  for (int i = 0; i < 3; ++i) {
    stock_wcs.min[i] = stock_setup.min[i] - wcs_origin[i];
    stock_wcs.max[i] = stock_setup.max[i] - wcs_origin[i];
    mesh_wcs.min[i] = mesh_box.min[i] - wcs_origin[i];
    mesh_wcs.max[i] = mesh_box.max[i] - wcs_origin[i];
  }

  std::map<std::string, CncTool> tools_by_id;
  if (tools_v && tools_v->is_arr()) {
    for (const auto& tv : tools_v->arr) {
      CncTool t;
      t.id = tv.str_or("id", "tool_1");
      t.number = static_cast<int>(tv.num_or("number", 1));
      t.type = tv.str_or("type", "flat");
      t.diameter = tv.num_or("diameter", 6.0);
      t.fluteLength = tv.num_or("fluteLength", 20.0);
      t.exposedLength = tv.num_or("exposedLength", 32.0);
      t.shankDiameter = tv.num_or("shankDiameter", t.diameter);
      t.holderDiameter = tv.num_or("holderDiameter", 20.0);
      t.holderLength = tv.num_or("holderLength", 25.0);
      t.cornerRadius = tv.num_or("cornerRadius", 0.0);
      t.vAngle = tv.num_or("vAngle", 90.0);
      t.centerCutting = tv.bool_or("centerCutting", true);
      tools_by_id[t.id] = t;
    }
  }

  std::vector<CncOp> ops;
  if (ops_v && ops_v->is_arr()) {
    for (const auto& ov : ops_v->arr) {
      CncOp op;
      op.id = ov.str_or("id", "op");
      op.enabled = ov.bool_or("enabled", true);
      op.type = ov.str_or("type", "pocket");
      op.toolId = ov.str_or("toolId", "");
      op.side = ov.str_or("side", "outside");
      op.pattern = ov.str_or("pattern", "offset");
      op.entryMode = ov.str_or("entryMode", "plunge");
      op.direction = ov.str_or("direction", "ccw");
      op.cutMode = ov.str_or("cutMode", "climb");
      op.finishPass = ov.bool_or("finishPass", false);
      op.leadRadius = ov.num_or("leadRadius", 0.0);
      op.topHeight = ov.num_or("topHeight", stock_wcs.max[2]);
      op.bottomHeight = ov.num_or("bottomHeight", stock_wcs.min[2]);
      op.stepdown = ov.num_or("stepdown", 1.5);
      op.stepover = ov.num_or("stepover", 2.4);
      op.feed = ov.num_or("feed", 800.0);
      op.plunge = ov.num_or("plunge", 250.0);
      op.rpm = ov.num_or("rpm", 12000.0);
      op.radialAllowance = ov.num_or("radialAllowance", 0.0);
      op.axialAllowance = ov.num_or("axialAllowance", 0.0);
      op.peckDepth = ov.num_or("peckDepth", 2.0);
      op.tolerance = ov.num_or("tolerance", 0.02);
      if (const JVal* reg = ov.get("region")) {
        if (const JVal* holes = reg->get("holes")) {
          if (holes->is_arr()) {
            for (const auto& hv : holes->arr) {
              if (hv.is_arr() && hv.arr.size() >= 2) {
                op.holes.push_back({hv.arr[0].num, hv.arr[1].num});
              } else if (hv.is_obj()) {
                op.holes.push_back({hv.num_or("x", 0.0), hv.num_or("y", 0.0)});
              }
            }
          }
        }
        if (const JVal* loops = reg->get("loops")) {
          if (loops->is_arr()) {
            for (const auto& lv : loops->arr) {
              if (!lv.is_arr()) continue;
              Path p;
              for (const auto& pt : lv.arr) {
                if (pt.is_arr() && pt.arr.size() >= 2) {
                  p.push_back(IntPoint(to_clip(pt.arr[0].num), to_clip(pt.arr[1].num)));
                }
              }
              if (p.size() >= 3) op.explicitRegion.push_back(p);
            }
          }
        }
      }
      if (const JVal* tabs = ov.get("tabs")) {
        if (tabs->is_arr()) {
          for (const auto& tv : tabs->arr) {
            op.tabs.push_back({tv.num_or("x", 0.0), tv.num_or("y", 0.0), tv.num_or("width", 5.0), tv.num_or("height", 2.0)});
          }
        }
      }
      op.autoTabCount = static_cast<int>(ov.num_or("autoTabCount", 0.0));
      op.autoTabWidth = ov.num_or("autoTabWidth", 5.0);
      op.autoTabHeight = ov.num_or("autoTabHeight", 2.0);
      ops.push_back(op);
    }
  }

  // 3. Extract silhouette or OpenCAMLib STLSurf once if needed
  Paths silhouette;
  bool silhouette_built = false;
  std::shared_ptr<ocl::STLSurf> ocl_surf;

  std::vector<std::vector<CncMotion>> per_op_motions(ops.size());
  std::vector<int> enabled_op_indices;

  if (!has_wcs_offset) {
    diags.push_back({"CNC_WCS_UNVERIFIED", "", "WCS-to-MCS offset is unknown; machine travel not verified", false});
  }

  for (size_t i = 0; i < ops.size(); ++i) {
    if (static_cast<int>(i) > CNC_MAX_OP_INDEX) {
      diags.push_back({"CNC_ENCODING_OVERFLOW", ops[i].id, "Operation index exceeds 16-bit encoding limit", true});
      break;
    }
    const CncOp& op = ops[i];
    if (!op.enabled) continue;
    auto tit = tools_by_id.find(op.toolId);
    if (tit == tools_by_id.end()) {
      diags.push_back({"CNC_TOOL_MISSING", op.id, "Referenced tool not found", true});
      continue;
    }
    const CncTool& tool = tit->second;
    if (op.entryMode != "plunge" && op.entryMode != "ramp" && op.entryMode != "helix") {
      diags.push_back({"CNC_ENTRY_UNSUPPORTED", op.id, "Unsupported entry mode", true});
      continue;
    }
    if (!(clearance_z >= retract_z && retract_z >= feed_z && feed_z >= op.topHeight && op.topHeight >= op.bottomHeight)) {
      diags.push_back({"CNC_UNSAFE_TRANSFER", op.id, "Heights must satisfy clearance >= retract >= feed >= top >= bottom", true});
      continue;
    }

    if (op.type == "face") {
      generate_facing(op, tool, stock_wcs, clearance_z, retract_z, static_cast<int>(i), per_op_motions[i]);
    } else if (op.type == "profile") {
      Paths reg = op.explicitRegion;
      if (reg.empty()) {
        if (!silhouette_built) {
          silhouette = extract_mesh_silhouette(tris, wcs_origin[0], wcs_origin[1]);
          silhouette_built = true;
        }
        reg = silhouette;
      }
      generate_profile(op, tool, reg, stock_wcs, clearance_z, retract_z, static_cast<int>(i), per_op_motions[i], diags);
    } else if (op.type == "pocket") {
      Paths reg = op.explicitRegion;
      if (reg.empty()) {
        if (!silhouette_built) {
          silhouette = extract_mesh_silhouette(tris, wcs_origin[0], wcs_origin[1]);
          silhouette_built = true;
        }
        Path stock_rect = make_rect_path(stock_wcs.min[0], stock_wcs.min[1], stock_wcs.max[0], stock_wcs.max[1]);
        Clipper cl;
        cl.AddPath(stock_rect, ptSubject, true);
        cl.AddPaths(silhouette, ptClip, true);
        cl.Execute(ctDifference, reg, pftNonZero, pftNonZero);
      }
      generate_pocket(op, tool, reg, clearance_z, retract_z, static_cast<int>(i), per_op_motions[i], diags);
    } else if (op.type == "drill") {
      generate_drill(op, tool, clearance_z, retract_z, static_cast<int>(i), per_op_motions[i], diags);
    } else if (op.type == "rough3d" || op.type == "finishRaster" || op.type == "finishWaterline") {
      if (!ocl_surf) ocl_surf = build_ocl_surf(tris, wcs_origin);
      if (op.type == "rough3d") {
        generate_rough3d(op, tool, *ocl_surf, stock_wcs, clearance_z, retract_z, static_cast<int>(i), per_op_motions[i], diags);
      } else if (op.type == "finishRaster") {
        generate_finish_raster(op, tool, *ocl_surf, stock_wcs, clearance_z, retract_z, static_cast<int>(i), per_op_motions[i], diags);
      } else {
        generate_finish_waterline(op, tool, *ocl_surf, clearance_z, retract_z, static_cast<int>(i), per_op_motions[i], diags);
      }
    } else {
      diags.push_back({"CNC_UNSUPPORTED_COMMAND", op.id, "Operation type not supported in 2.5D kernel", true});
      continue;
    }

    validate_motions(per_op_motions[i], op, tool, stock_wcs, mesh_wcs, fixtures_wcs, clearance_z,
                     sacrificial_depth, travel_mcs, has_wcs_offset, wcs_offset, diags);
    enabled_op_indices.push_back(static_cast<int>(i));

    if (!progress_cb.isUndefined() && !progress_cb.isNull()) {
      double frac = static_cast<double>(i + 1) / static_cast<double>(std::max<size_t>(1, ops.size()));
      progress_cb(frac, op.id);
    }
  }

  bool has_blocking = false;
  for (const auto& d : diags) {
    if (d.blocking) has_blocking = true;
    em::val dv = em::val::object();
    dv.set("code", d.code);
    dv.set("opId", d.opId);
    dv.set("message", d.message);
    dv.set("blocking", d.blocking);
    diags_arr.call<void>("push", dv);
  }

  // 4. Build viewer layers (one layer per operation, stride 8)
  em::val layers_arr = em::val::array();
  size_t total_cut_segs = 0;
  size_t total_rapid_segs = 0;
  double total_cut_mm = 0.0;
  for (int op_idx : enabled_op_indices) {
    const auto& mots = per_op_motions[op_idx];
    const CncOp& op = ops[op_idx];
    double width = 3.175;
    auto tit = tools_by_id.find(op.toolId);
    if (tit != tools_by_id.end()) width = tit->second.diameter;

    std::vector<float> pbuf;
    std::vector<float> wbuf;
    pbuf.reserve(mots.size() * CNC_STRIDE);
    wbuf.reserve(mots.size());
    for (const auto& m : mots) {
      double dist = std::hypot(m.x1 - m.x0, m.y1 - m.y0, m.z1 - m.z0);
      if (dist < CNC_EPS) continue;
      float enc = static_cast<float>(m.role + (op_idx << 4));
      pbuf.push_back(static_cast<float>(m.x0 + wcs_origin[0]));
      pbuf.push_back(static_cast<float>(m.y0 + wcs_origin[1]));
      pbuf.push_back(static_cast<float>(m.z0 + wcs_origin[2]));
      pbuf.push_back(enc);
      pbuf.push_back(static_cast<float>(m.x1 + wcs_origin[0]));
      pbuf.push_back(static_cast<float>(m.y1 + wcs_origin[1]));
      pbuf.push_back(static_cast<float>(m.z1 + wcs_origin[2]));
      pbuf.push_back(enc);
      if (m.role == CNC_ROLE_TRAVEL) {
        wbuf.push_back(0.0f);
        ++total_rapid_segs;
      } else {
        wbuf.push_back(static_cast<float>(width));
        ++total_cut_segs;
        total_cut_mm += dist;
      }
    }
    em::val ly = em::val::object();
    ly.set("z", op.bottomHeight + wcs_origin[2]);
    em::val js_paths = em::val::global("Float32Array").new_(pbuf.size());
    if (!pbuf.empty()) {
      js_paths.call<void>("set", em::val(em::typed_memory_view(pbuf.size(), pbuf.data())));
    }
    em::val js_widths = em::val::global("Float32Array").new_(wbuf.size());
    if (!wbuf.empty()) {
      js_widths.call<void>("set", em::val(em::typed_memory_view(wbuf.size(), wbuf.data())));
    }
    ly.set("paths", js_paths);
    ly.set("widths", js_widths);
    layers_arr.call<void>("push", ly);
  }

  // 5. Post-process: contiguous tool runs when M6 is unsupported (A -> B -> A => 3 files)
  em::val files_arr = em::val::array();
  std::string combined_gcode;
  if (!has_blocking && !enabled_op_indices.empty()) {
    std::vector<const std::vector<CncMotion>*> all_ptrs;
    for (int op_idx : enabled_op_indices) all_ptrs.push_back(&per_op_motions[op_idx]);
    combined_gcode = format_nc_program(all_ptrs, enabled_op_indices, ops, tools_by_id,
                                       dialect, supports_m6, spindle_dwell, start_gcode, end_gcode);
    if (supports_m6) {
      em::val fobj = em::val::object();
      fobj.set("name", "01_program.nc");
      fobj.set("gcode", combined_gcode);
      files_arr.call<void>("push", fobj);
    } else {
      size_t run_start = 0;
      int file_seq = 1;
      while (run_start < enabled_op_indices.size()) {
        int tool_num = 1;
        auto tit0 = tools_by_id.find(ops[enabled_op_indices[run_start]].toolId);
        if (tit0 != tools_by_id.end()) tool_num = tit0->second.number;
        size_t run_end = run_start + 1;
        while (run_end < enabled_op_indices.size()) {
          int next_tool = 1;
          auto tit1 = tools_by_id.find(ops[enabled_op_indices[run_end]].toolId);
          if (tit1 != tools_by_id.end()) next_tool = tit1->second.number;
          if (next_tool != tool_num) break;
          ++run_end;
        }
        std::vector<const std::vector<CncMotion>*> run_ptrs;
        std::vector<int> run_indices;
        em::val op_idx_arr = em::val::array();
        for (size_t k = run_start; k < run_end; ++k) {
          int idx = enabled_op_indices[k];
          run_ptrs.push_back(&per_op_motions[idx]);
          run_indices.push_back(idx);
          op_idx_arr.call<void>("push", idx);
        }
        char fname[64];
        std::snprintf(fname, sizeof(fname), "%02d_T%d.nc", file_seq, tool_num);
        em::val fobj = em::val::object();
        fobj.set("name", std::string(fname));
        fobj.set("toolNumber", tool_num);
        fobj.set("opIndices", op_idx_arr);
        fobj.set("gcode", format_nc_program(run_ptrs, run_indices, ops, tools_by_id,
                                            dialect, false, spindle_dwell, start_gcode, end_gcode));
        files_arr.call<void>("push", fobj);
        ++file_seq;
        run_start = run_end;
      }
    }
  }

  em::val stats = em::val::object();
  stats.set("cnc", true);
  stats.set("layers", static_cast<int>(enabled_op_indices.size()));
  stats.set("operations", static_cast<int>(enabled_op_indices.size()));
  stats.set("path_segments", static_cast<int>(total_cut_segs));
  stats.set("travel_segments", static_cast<int>(total_rapid_segs));
  stats.set("cut_length_mm", total_cut_mm);

  std::string val_status = "passed";
  if (has_blocking) val_status = "failed";
  else if (!has_wcs_offset) val_status = "incomplete";
  stats.set("validationStatus", val_status);

  em::val stock_box_js = em::val::object();
  em::val smin_arr = em::val::array();
  em::val smax_arr = em::val::array();
  for (int i = 0; i < 3; ++i) {
    smin_arr.call<void>("push", stock_setup.min[i]);
    smax_arr.call<void>("push", stock_setup.max[i]);
  }
  stock_box_js.set("min", smin_arr);
  stock_box_js.set("max", smax_arr);
  em::val wcs_origin_js = em::val::object();
  wcs_origin_js.set("x", wcs_origin[0]);
  wcs_origin_js.set("y", wcs_origin[1]);
  wcs_origin_js.set("z", wcs_origin[2]);

  result.set("valid", !has_blocking);
  result.set("validationStatus", val_status);
  result.set("diagnostics", diags_arr);
  result.set("layers", layers_arr);
  result.set("gcode", combined_gcode);
  result.set("files", files_arr);
  result.set("stockBox", stock_box_js);
  result.set("wcsOrigin", wcs_origin_js);
  result.set("stats", stats);
  return result;
}
