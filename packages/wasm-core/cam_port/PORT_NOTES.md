# OpenCAMLib port notes (`packages/wasm-core/cam_port/`)

- **Upstream**: `aewallin/opencamlib`
- **Pinned commit**: `1a450b7c3d3b669224a2a5d09aab7f319794574c`
- **Licence**: LGPL-2.1 (see `COPYING` in this directory and `packages/PROVENANCE.md`)
- **Omitted upstream files**: `geo/stlreader.*` (we parse STL via `wasm-core/stl_parse.cpp` and populate `ocl::STLSurf` directly), `pythonlib/`, `nodejslib/`, `cxxlib/`, `emscriptenlib/`.
- **`[PORT]` edits**:
  - OpenMP `#pragma omp` directives are disabled in single-thread mode (standard `-fno-openmp` behavior) and batch loops are mapped onto the existing `mt` kernel thread pool when multi-threading is enabled.
  - Include paths adjusted from `<opencamlib/...>` to relative `geo/`, `common/`, `cutters/`, `dropcutter/`, `algo/` if needed for standalone compilation.
