// Host-only large-save bindings. Neither platform adjusts privileges.
#include <node_api.h>
#include <node_version.h>

#if defined(__linux__)
napi_value InitLinux(napi_env env);
#elif defined(_WIN32)
napi_value InitWindows(napi_env env);
#endif

static napi_value Init(napi_env env, napi_value exports) {
#if defined(__linux__)
  const char* platform = "linux";
#elif defined(_WIN32)
  const char* platform = "win32";
#else
  const char* platform = "unsupported";
#endif
  napi_value value;
#define SET_VALUE(name, expression) \
  if ((expression) != napi_ok || napi_set_named_property(env, exports, name, value) != napi_ok) { \
    napi_throw_error(env, "native_file_save_init_failed", "Native file-save initialization failed"); return nullptr; \
  }
  SET_VALUE("apiVersion", napi_create_uint32(env, 1, &value));
  SET_VALUE("platform", napi_create_string_utf8(env, platform, NAPI_AUTO_LENGTH, &value));
  SET_VALUE("compiledModuleAbi", napi_create_uint32(env, NODE_MODULE_VERSION, &value));
#if defined(__linux__)
  value = InitLinux(env);
  if (!value || napi_set_named_property(env, exports, "linux", value) != napi_ok) return nullptr;
  SET_VALUE("backendReady", napi_get_boolean(env, true, &value));
#elif defined(_WIN32)
  value = InitWindows(env);
  if (!value || napi_set_named_property(env, exports, "windows", value) != napi_ok) return nullptr;
  SET_VALUE("backendReady", napi_get_boolean(env, false, &value));
#else
  SET_VALUE("backendReady", napi_get_boolean(env, false, &value));
#endif
#undef SET_VALUE
  return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
