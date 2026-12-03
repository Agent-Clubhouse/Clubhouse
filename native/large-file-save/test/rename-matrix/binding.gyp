{
  "targets": [{
    "target_name": "rename_matrix",
    "sources": ["probe.cc"],
    "defines": ["NAPI_VERSION=8", "_WIN32_WINNT=0x0A00", "_HAS_EXCEPTIONS=1"],
    "defines!": ["_HAS_EXCEPTIONS=0"],
    "msvs_settings": {"VCCLCompilerTool": {"ExceptionHandling": 1}}
  }]
}
