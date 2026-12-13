// Native OpenCAMLib reference driver for WASM vs native parity verification.
// Zero ternary operators per repository rules.

#include "stlsurf.hpp"
#include "triangle.hpp"
#include "ballcutter.hpp"
#include "batchdropcutter.hpp"

#include <cstdio>
#include <cmath>

int main() {
  ocl::STLSurf surf;
  // Wedge in WCS (wcsOrigin = [0, 0, 12], so z is shifted by -12)
  const double z_shift = -12.0;
  const double tris[12][3][3] = {
    {{0, 0, 0}, {20, 20, 0}, {20, 0, 0}},
    {{0, 0, 0}, {0, 20, 0}, {20, 20, 0}},
    {{0, 0, 2}, {20, 0, 10}, {20, 20, 10}},
    {{0, 0, 2}, {20, 20, 10}, {0, 20, 2}},
    {{0, 0, 0}, {20, 0, 0}, {20, 0, 10}},
    {{0, 0, 0}, {20, 0, 10}, {0, 0, 2}},
    {{0, 20, 0}, {20, 20, 10}, {20, 20, 0}},
    {{0, 20, 0}, {0, 20, 2}, {20, 20, 10}},
    {{0, 0, 0}, {0, 0, 2}, {0, 20, 2}},
    {{0, 0, 0}, {0, 20, 2}, {0, 20, 0}},
    {{20, 0, 0}, {20, 20, 0}, {20, 20, 10}},
    {{20, 0, 0}, {20, 20, 10}, {20, 0, 10}},
  };
  for (int i = 0; i < 12; ++i) {
    ocl::Point p0(tris[i][0][0], tris[i][0][1], tris[i][0][2] + z_shift);
    ocl::Point p1(tris[i][1][0], tris[i][1][1], tris[i][1][2] + z_shift);
    ocl::Point p2(tris[i][2][0], tris[i][2][1], tris[i][2][2] + z_shift);
    surf.addTriangle(ocl::Triangle(p0, p1, p2));
  }

  ocl::BallCutter cutter(4.0, 20.0);
  ocl::BatchDropCutter bdc;
  bdc.setSTL(surf);
  bdc.setCutter(&cutter);
  for (double x = 0.0; x <= 20.0 + 1e-6; x += 1.0) {
    ocl::CLPoint pt(x, 10.0, -10.0);
    bdc.appendPoint(pt);
  }
  bdc.run();
  auto pts = bdc.getCLPoints();
  for (const auto& p : pts) {
    double z = p.z;
    if (z < -10.0) z = -10.0;
    if (z > 0.0) z = 0.0;
    std::printf("%.3f %.3f %.3f\n", p.x, p.y, z);
  }
  return 0;
}
