// travel_phase.cpp — in-kernel Morton Z-order + bounded-window 2-opt TSP for Paths before G-code emission.
// Zero ternary operators (repo convention). Deterministic on both st and mt builds.
#include "travel_phase.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <numeric>
#include <vector>

namespace travel_phase {

int mode = OFF;

namespace {

constexpr double kImproveEps = 1e-6;
constexpr int kMaxIterSmall = 64;
constexpr int kMaxIterLarge = 32;
constexpr size_t kLargeThreshold = 256;
constexpr size_t kWindowLarge = 96;

uint32_t split_by_1(uint32_t x) {
  x &= 0x0000ffffu;
  x = (x | (x << 8u)) & 0x00ff00ffu;
  x = (x | (x << 4u)) & 0x0f0f0f0fu;
  x = (x | (x << 2u)) & 0x33333333u;
  x = (x | (x << 1u)) & 0x55555555u;
  return x;
}

uint32_t morton2d(uint32_t x, uint32_t y) {
  return split_by_1(x) | (split_by_1(y) << 1u);
}

struct Chain {
  double sx = 0.0;
  double sy = 0.0;
  double ex = 0.0;
  double ey = 0.0;
  double mx = 0.0;
  double my = 0.0;
  size_t origIdx = 0;
  bool reversible = false;
};

inline double dist_xy(double ax, double ay, double bx, double by) {
  return std::hypot(bx - ax, by - ay);
}

double tour_length(const std::vector<Chain>& chains,
                   const std::vector<uint32_t>& order,
                   const std::vector<uint8_t>& flips,
                   double startX,
                   double startY) {
  double total = 0.0;
  double curX = startX;
  double curY = startY;
  for (size_t p = 0; p < order.size(); ++p) {
    const Chain& c = chains[order[p]];
    double enX = c.sx;
    double enY = c.sy;
    double exX = c.ex;
    double exY = c.ey;
    if (flips[p] != 0) {
      enX = c.ex;
      enY = c.ey;
      exX = c.sx;
      exY = c.sy;
    }
    total += dist_xy(curX, curY, enX, enY);
    curX = exX;
    curY = exY;
  }
  return total;
}

void greedy_nn(const std::vector<Chain>& chains,
               double startX,
               double startY,
               std::vector<uint32_t>& order,
               std::vector<uint8_t>& flips) {
  const size_t n = chains.size();
  order.resize(n);
  flips.assign(n, 0);
  std::vector<uint8_t> used(n, 0);
  double curX = startX;
  double curY = startY;
  for (size_t step = 0; step < n; ++step) {
    size_t bestIdx = 0;
    uint8_t bestFlip = 0;
    double bestD2 = 1e300;
    bool found = false;
    for (size_t i = 0; i < n; ++i) {
      if (used[i] != 0) continue;
      const Chain& c = chains[i];
      const double dx0 = c.sx - curX;
      const double dy0 = c.sy - curY;
      const double d0 = dx0 * dx0 + dy0 * dy0;
      if (!found || d0 < bestD2) {
        bestD2 = d0;
        bestIdx = i;
        bestFlip = 0;
        found = true;
      }
      if (c.reversible) {
        const double dx1 = c.ex - curX;
        const double dy1 = c.ey - curY;
        const double d1 = dx1 * dx1 + dy1 * dy1;
        if (d1 < bestD2) {
          bestD2 = d1;
          bestIdx = i;
          bestFlip = 1;
        }
      }
    }
    used[bestIdx] = 1;
    order[step] = static_cast<uint32_t>(bestIdx);
    flips[step] = bestFlip;
    const Chain& chosen = chains[bestIdx];
    if (bestFlip != 0) {
      curX = chosen.sx;
      curY = chosen.sy;
    } else {
      curX = chosen.ex;
      curY = chosen.ey;
    }
  }
}

void run_2opt(const std::vector<Chain>& chains,
              std::vector<uint32_t>& order,
              std::vector<uint8_t>& flips,
              double startX,
              double startY) {
  const size_t n = chains.size();
  if (n <= 1) return;
  size_t window = n;
  int maxIter = kMaxIterSmall;
  if (n > kLargeThreshold) {
    window = kWindowLarge;
    maxIter = kMaxIterLarge;
  }

  auto entry_of = [&](size_t pos, bool flipVal, double& ox, double& oy) {
    const Chain& c = chains[order[pos]];
    if (flipVal) {
      ox = c.ex;
      oy = c.ey;
    } else {
      ox = c.sx;
      oy = c.sy;
    }
  };
  auto exit_of = [&](size_t pos, bool flipVal, double& ox, double& oy) {
    const Chain& c = chains[order[pos]];
    if (flipVal) {
      ox = c.sx;
      oy = c.sy;
    } else {
      ox = c.ex;
      oy = c.ey;
    }
  };
  auto flip_after_rev = [&](size_t pos) -> bool {
    const Chain& c = chains[order[pos]];
    if (c.reversible) return flips[pos] == 0;
    return flips[pos] != 0;
  };

  bool hasIrrevOpen = false;
  for (size_t i = 0; i < n; ++i) {
    const Chain& c = chains[i];
    if (!c.reversible) {
      const double dx = c.ex - c.sx;
      const double dy = c.ey - c.sy;
      if (dx * dx + dy * dy > 1e-8) {
        hasIrrevOpen = true;
        break;
      }
    }
  }

  std::vector<double> diffPrefix;
  if (hasIrrevOpen) diffPrefix.assign(n, 0.0);

  for (int iter = 0; iter < maxIter; ++iter) {
    if (hasIrrevOpen) {
      diffPrefix[0] = 0.0;
      for (size_t k = 0; k + 1 < n; ++k) {
        double oax = 0.0, oay = 0.0, obx = 0.0, oby = 0.0;
        exit_of(k, flips[k] != 0, oax, oay);
        entry_of(k + 1, flips[k + 1] != 0, obx, oby);
        const double fwd = dist_xy(oax, oay, obx, oby);

        double nax = 0.0, nay = 0.0, nbx = 0.0, nby = 0.0;
        exit_of(k + 1, flip_after_rev(k + 1), nax, nay);
        entry_of(k, flip_after_rev(k), nbx, nby);
        const double rev = dist_xy(nax, nay, nbx, nby);
        diffPrefix[k + 1] = diffPrefix[k] + (rev - fwd);
      }
    }

    double bestDelta = 0.0;
    int bestKind = 0;  // 1 = 2-opt, 2 = single flip
    size_t bestI = 0;
    size_t bestJ = 0;

    // 1. Single reversible chain flips
    for (size_t i = 0; i < n; ++i) {
      if (!chains[order[i]].reversible) continue;
      double enX = 0.0, enY = 0.0, exX = 0.0, exY = 0.0;
      entry_of(i, flips[i] != 0, enX, enY);
      exit_of(i, flips[i] != 0, exX, exY);
      double before = 0.0;
      double after = 0.0;
      if (i > 0) {
        double px = 0.0, py = 0.0;
        exit_of(i - 1, flips[i - 1] != 0, px, py);
        before += dist_xy(px, py, enX, enY);
        after += dist_xy(px, py, exX, exY);
      } else {
        before += dist_xy(startX, startY, enX, enY);
        after += dist_xy(startX, startY, exX, exY);
      }
      if (i + 1 < n) {
        double nx = 0.0, ny = 0.0;
        entry_of(i + 1, flips[i + 1] != 0, nx, ny);
        before += dist_xy(exX, exY, nx, ny);
        after += dist_xy(enX, enY, nx, ny);
      }
      const double delta = after - before;
      if (delta < -kImproveEps && delta < bestDelta - kImproveEps) {
        bestDelta = delta;
        bestKind = 2;
        bestI = i;
        bestJ = i;
      }
    }

    // 2. Bounded-window 2-opt reversals [i..j]
    for (size_t i = 0; i + 1 < n; ++i) {
      size_t jLimit = n;
      if (i + 1 + window < jLimit) jLimit = i + 1 + window;
      double enIX = 0.0, enIY = 0.0;
      entry_of(i, flips[i] != 0, enIX, enIY);
      double prevX = startX;
      double prevY = startY;
      if (i > 0) exit_of(i - 1, flips[i - 1] != 0, prevX, prevY);
      const double oldLeft = dist_xy(prevX, prevY, enIX, enIY);
      double newExJX = 0.0, newExJY = 0.0;
      exit_of(i, flip_after_rev(i), newExJX, newExJY);

      for (size_t j = i + 1; j < jLimit; ++j) {
        double exJX = 0.0, exJY = 0.0;
        exit_of(j, flips[j] != 0, exJX, exJY);
        double newEnIX = 0.0, newEnIY = 0.0;
        entry_of(j, flip_after_rev(j), newEnIX, newEnIY);

        double before = oldLeft;
        double after = dist_xy(prevX, prevY, newEnIX, newEnIY);
        if (j + 1 < n) {
          double nextX = 0.0, nextY = 0.0;
          entry_of(j + 1, flips[j + 1] != 0, nextX, nextY);
          before += dist_xy(exJX, exJY, nextX, nextY);
          after += dist_xy(newExJX, newExJY, nextX, nextY);
        }
        double delta = after - before;
        if (hasIrrevOpen) delta += diffPrefix[j] - diffPrefix[i];
        if (delta < -kImproveEps && delta < bestDelta - kImproveEps) {
          bestDelta = delta;
          bestKind = 1;
          bestI = i;
          bestJ = j;
        }
      }
    }

    if (bestKind == 0) break;
    if (bestKind == 2) {
      flips[bestI] = static_cast<uint8_t>(1 - flips[bestI]);
    } else {
      size_t lo = bestI;
      size_t hi = bestJ;
      while (lo < hi) {
        std::swap(order[lo], order[hi]);
        const bool flLo = flip_after_rev(lo);
        const bool flHi = flip_after_rev(hi);
        uint8_t vLo = 0;
        uint8_t vHi = 0;
        if (flLo) vLo = 1;
        if (flHi) vHi = 1;
        flips[lo] = vLo;
        flips[hi] = vHi;
        ++lo;
        --hi;
      }
      if (lo == hi) {
        const bool flMid = flip_after_rev(lo);
        if (flMid) flips[lo] = 1;
        else flips[lo] = 0;
      }
    }
  }
}

}  // namespace

void optimize_paths(Paths& paths, bool reversible, double startX, double startY) {
  if (mode == OFF || paths.size() <= 1) return;

  std::vector<Chain> chains;
  chains.reserve(paths.size());
  for (size_t i = 0; i < paths.size(); ++i) {
    if (paths[i].size() < 2) continue;
    Chain c;
    c.sx = paths[i].front().x() * INV;
    c.sy = paths[i].front().y() * INV;
    c.ex = paths[i].back().x() * INV;
    c.ey = paths[i].back().y() * INV;
    c.mx = 0.5 * (c.sx + c.ex);
    c.my = 0.5 * (c.sy + c.ey);
    c.origIdx = i;
    c.reversible = reversible;
    chains.push_back(c);
  }
  const size_t n = chains.size();
  if (n <= 1) return;

  std::vector<uint32_t> idOrder(n);
  std::iota(idOrder.begin(), idOrder.end(), 0u);
  std::vector<uint8_t> idFlips(n, 0);
  const double origLen = tour_length(chains, idOrder, idFlips, startX, startY);

  // Fast greedy nearest-neighbor seed (handles reversed open paths immediately)
  std::vector<uint32_t> order;
  std::vector<uint8_t> flips;
  greedy_nn(chains, startX, startY, order, flips);
  run_2opt(chains, order, flips, startX, startY);
  double bestLen = tour_length(chains, order, flips, startX, startY);
  std::vector<uint32_t> bestOrder = order;
  std::vector<uint8_t> bestFlips = flips;

  // For smaller groups, also compare against Morton Z-order + 2-opt
  if (n <= kLargeThreshold) {
    double minX = chains[0].mx, maxX = chains[0].mx;
    double minY = chains[0].my, maxY = chains[0].my;
    for (size_t i = 1; i < n; ++i) {
      if (chains[i].mx < minX) minX = chains[i].mx;
      if (chains[i].mx > maxX) maxX = chains[i].mx;
      if (chains[i].my < minY) minY = chains[i].my;
      if (chains[i].my > maxY) maxY = chains[i].my;
    }
    double spanX = maxX - minX;
    double spanY = maxY - minY;
    if (spanX < 1e-6) spanX = 1.0;
    if (spanY < 1e-6) spanY = 1.0;

    std::vector<std::pair<uint32_t, uint32_t>> keys(n);
    for (size_t i = 0; i < n; ++i) {
      const uint32_t qx = static_cast<uint32_t>(std::clamp((chains[i].mx - minX) / spanX * 65535.0, 0.0, 65535.0));
      const uint32_t qy = static_cast<uint32_t>(std::clamp((chains[i].my - minY) / spanY * 65535.0, 0.0, 65535.0));
      keys[i] = { morton2d(qx, qy), static_cast<uint32_t>(i) };
    }
    std::sort(keys.begin(), keys.end());
    std::vector<uint32_t> mOrder(n);
    for (size_t i = 0; i < n; ++i) mOrder[i] = keys[i].second;
    std::vector<uint8_t> mFlips(n, 0);
    run_2opt(chains, mOrder, mFlips, startX, startY);
    const double mLen = tour_length(chains, mOrder, mFlips, startX, startY);
    if (mLen < bestLen - kImproveEps) {
      bestLen = mLen;
      bestOrder = std::move(mOrder);
      bestFlips = std::move(mFlips);
    }
  }

  // Monotonicity guard: never worsen travel distance
  if (bestLen >= origLen - kImproveEps) return;

  Paths reordered;
  reordered.reserve(paths.size());
  for (size_t p = 0; p < n; ++p) {
    const size_t idx = chains[bestOrder[p]].origIdx;
    Path item = std::move(paths[idx]);
    if (bestFlips[p] != 0) std::reverse(item.begin(), item.end());
    reordered.push_back(std::move(item));
  }
  paths = std::move(reordered);
}

}  // namespace travel_phase
