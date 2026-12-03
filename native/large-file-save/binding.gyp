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
        ]
      ]
    }
  ]
}
