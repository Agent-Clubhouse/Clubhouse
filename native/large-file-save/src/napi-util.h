#pragma once
#include <node_api.h>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <string>
#include <vector>
#include <stdexcept>

namespace save_native {
struct Failure { const char* code; const char* operation; };
inline void check(napi_status status) { if (status != napi_ok) throw Failure{"EINVAL", "native_arguments"}; }
inline napi_value text(napi_env env, const std::string& value) { napi_value result; check(napi_create_string_utf8(env, value.data(), value.size(), &result)); return result; }
inline napi_value number(napi_env env, double value) { napi_value result; check(napi_create_double(env, value, &result)); return result; }
inline napi_value boolean(napi_env env, bool value) { napi_value result; check(napi_get_boolean(env, value, &result)); return result; }
inline napi_value object(napi_env env) { napi_value result; check(napi_create_object(env, &result)); return result; }
inline void property(napi_env env, napi_value target, const char* name, napi_value value) { check(napi_set_named_property(env, target, name, value)); }
inline napi_value nothing(napi_env env) { napi_value result; check(napi_get_undefined(env, &result)); return result; }
inline napi_value bytes(napi_env env, const void* data, size_t length) { napi_value result; check(napi_create_buffer_copy(env, length, data, nullptr, &result)); return result; }
inline std::string string(napi_env env, napi_value value, size_t maximum = 1024 * 1024) {
  size_t length = 0; check(napi_get_value_string_utf8(env, value, nullptr, 0, &length));
  if (length > maximum) throw Failure{"E2BIG", "native_string"};
  std::vector<char> buffer(length + 1); size_t written;
  check(napi_get_value_string_utf8(env, value, buffer.data(), buffer.size(), &written));
  std::string result(buffer.data(), written);
  if (result.find('\0') != std::string::npos) throw Failure{"EINVAL", "native_string"};
  return result;
}
inline std::string component(napi_env env, napi_value value) {
  auto result = string(env, value, 255);
  if (result.empty() || result == "." || result == ".." || result.find('/') != std::string::npos) throw Failure{"EINVAL", "native_component"};
  return result;
}
inline int64_t integer(napi_env env, napi_value value, int64_t maximum = INT32_MAX) {
  double result; check(napi_get_value_double(env, value, &result));
  if (!std::isfinite(result) || std::floor(result) != result || result < 0 || result > maximum) throw Failure{"EINVAL", "native_integer"};
  return static_cast<int64_t>(result);
}
inline bool option(napi_env env, napi_value object, const char* name) {
  bool present; check(napi_has_named_property(env, object, name, &present)); if (!present) return false;
  napi_value value; check(napi_get_named_property(env, object, name, &value));
  bool result; check(napi_get_value_bool(env, value, &result)); return result;
}
struct Arguments {
  napi_env env; napi_value values[8]; size_t count = 8;
  Arguments(napi_env e, napi_callback_info info, size_t expected) : env(e) {
    check(napi_get_cb_info(env, info, &count, values, nullptr, nullptr));
    if (count != expected) throw Failure{"EINVAL", "native_argument_count"};
  }
  napi_value operator[](size_t index) const { return values[index]; }
  int fd(size_t index) const { return static_cast<int>(integer(env, values[index])); }
};
template<class Function> napi_value call(napi_env env, Function function) {
  try { return function(); }
  catch (const Failure& failure) { napi_throw_error(env, failure.code, failure.operation); }
  catch (...) { napi_throw_error(env, "ENOMEM", "native_file_save_failed"); }
  return nullptr;
}
inline void expose(napi_env env, napi_value exports, const char* name, napi_callback callback) {
  napi_value function; check(napi_create_function(env, name, NAPI_AUTO_LENGTH, callback, nullptr, &function)); property(env, exports, name, function);
}
}
