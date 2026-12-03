{
  "targets": [
    {
      "target_name": "clubhouse_file_save",
      "sources": [
        "addon.cc"
      ],
      "defines": [
        "NAPI_VERSION=8"
      ],
      "conditions": [
        [
          "OS=='linux'",
          {
            "sources": [
              "src/linux.cc"
            ],
            "cflags_cc!": [
              "-fno-exceptions"
            ],
            "cflags_cc": [
              "-fexceptions",
              "-std=c++17"
            ],
            "cflags!": [
              "-fno-exceptions"
            ]
          }
        ],
        [
          "OS=='win'",
          {
            "sources": [
              "src/windows.cc"
            ],
            "libraries": [
              "Advapi32.lib"
            ],
            "msvs_settings": {
              "VCCLCompilerTool": {
                "ExceptionHandling": 1
              }
            },
            "defines": [
              "_WIN32_WINNT=0x0A00",
              "_HAS_EXCEPTIONS=1"
            ],
            "defines!": [
              "_HAS_EXCEPTIONS=0"
            ]
          }
        ]
      ]
    }
  ]
}
