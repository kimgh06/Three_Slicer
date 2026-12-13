#pragma once
#include <emscripten/val.h>
#include <string>

// CNC 2.5D / 3D CAM kernel entry point.
// Takes STL bytes (Uint8Array), a JSON request string ({machine, setup, stock, tools, ops}),
// and a progress callback function(fraction, message).
emscripten::val slice_cnc(const emscripten::val& stl_bytes,
                          const std::string& request_json,
                          const emscripten::val& progress_cb);
