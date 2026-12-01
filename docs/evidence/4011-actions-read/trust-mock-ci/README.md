# #4128 test mock CI correction

Part of #4011. Part of #4013. Product e05f411ccbce4442f572422badba9a1993e0398d, parent086330d7b00bbffb2b628bc20e4777e9ad8db881. Evidence child identical src/test. Original jobs143018479844 and143018479744 lacked trustOf in four partial Annex peer mocks after the Actions read authority import. Preserve original fixture overrides while importing the module's actual pure trust helper; no production change.

All four complete suites on product:148/148 passed (dispatcher-federation, dispatcher-federation-receiver, connection-grants, IPC annex-handlers). ESLint exits0, source whitespace check clean. Original assertions/mocks retained. Existing typecheck/runtime/device limits remain; no hosted retry/re-review. Separate #4130 corrections own a different branch even where these fixture files overlap. MBP owns normal green landing.
