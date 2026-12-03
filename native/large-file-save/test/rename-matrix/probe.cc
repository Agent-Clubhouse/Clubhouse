// Standalone diagnostic addon. Never linked into the production addon.
#include "../../src/napi-util.h"
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <winternl.h>
#include <memory>

namespace {
using namespace save_native;
using NtCreate = NTSTATUS (NTAPI*)(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK, PLARGE_INTEGER, ULONG, ULONG, ULONG, ULONG, PVOID, ULONG);
using NtSet = NTSTATUS (NTAPI*)(HANDLE, PIO_STATUS_BLOCK, PVOID, ULONG, FILE_INFORMATION_CLASS);
struct Close { void operator()(void* h) const { if (h && h != INVALID_HANDLE_VALUE) CloseHandle(h); } };
using Handle = std::unique_ptr<void, Close>;
struct Rename { ULONG flags; HANDLE root; ULONG bytes; WCHAR name[1]; };
static_assert(offsetof(Rename, root) == offsetof(FILE_RENAME_INFO, RootDirectory));
static_assert(offsetof(Rename, name) == offsetof(FILE_RENAME_INFO, FileName));

napi_value probe(napi_env env, napi_callback_info callback) {
  return call(env, [&]() {
    Arguments a(env, callback, 2);
    size_t size; check(napi_get_value_string_utf16(env, a[0], nullptr, 0, &size));
    std::vector<char16_t> input(size + 1); check(napi_get_value_string_utf16(env, a[0], input.data(), input.size(), &size));
    const std::wstring base(reinterpret_cast<wchar_t*>(input.data()), size);
    auto get = [&](const char* name) { napi_value item; check(napi_get_named_property(env, a[1], name, &item)); return static_cast<ULONG>(integer(env, item, UINT32_MAX)); };
    const auto create = reinterpret_cast<NtCreate>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtCreateFile"));
    const auto set = reinterpret_cast<NtSet>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtSetInformationFile"));
    if (!create || !set) throw Failure{"ENOTSUP", "nt_api"};
    auto result = object(env);
    auto finish = [&](const char* operation, NTSTATUS status) { property(env, result, "operation", text(env, operation)); property(env, result, "status", number(env, static_cast<ULONG>(status))); return result; };
    NTSTATUS status = 0;
    auto open = [&](HANDLE parent, const std::wstring& name, ACCESS_MASK access, ULONG share, bool directory) {
      UNICODE_STRING unicode{static_cast<USHORT>(name.size() * 2), static_cast<USHORT>(name.size() * 2), const_cast<PWSTR>(name.data())};
      OBJECT_ATTRIBUTES attributes{}; attributes.Length = sizeof(attributes); attributes.RootDirectory = parent; attributes.ObjectName = &unicode; attributes.Attributes = 0x40;
      IO_STATUS_BLOCK io{}; HANDLE value = nullptr;
      status = create(&value, access, &attributes, &io, nullptr, FILE_ATTRIBUTE_NORMAL, share, 1, 0x20 | 0x200000 | (directory ? 1 : 0x40), nullptr, 0);
      return Handle(status < 0 ? nullptr : value);
    };
    const ULONG inspect = READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_READ_EA | SYNCHRONIZE;
    const ULONG broad = inspect | FILE_LIST_DIRECTORY | FILE_ADD_FILE | FILE_ADD_SUBDIRECTORY | FILE_WRITE_ATTRIBUTES | DELETE;
    const auto slash = base.find_last_of(L"\\/");
    if (slash == std::wstring::npos) throw Failure{"EINVAL", "base_parent"};
    auto outer = open(nullptr, L"\\??\\" + base.substr(0, slash), inspect, 7, true);
    if (!outer) return finish("outer", status);
    const auto leaf = base.substr(slash + 1);
    auto pin = open(outer.get(), leaf, inspect, 7, true);
    if (!pin) return finish("pin", status);
    Handle residual;
    if (get("residual")) { residual = open(outer.get(), leaf, broad, 7, true); if (!residual) return finish("residual", status); }
    Handle root;
    if (get("method") == 0) root = open(pin.get(), L"", get("rootAccess"), get("rootShare"), true);
    else if (get("method") == 1) {
      const auto value = ReOpenFile(pin.get(), get("rootAccess"), get("rootShare"), FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
      if (value == INVALID_HANDLE_VALUE) {
        // ReOpenFile exposes Win32 error codes, not an NTSTATUS.
        return finish("root-Win32-error", static_cast<NTSTATUS>(GetLastError()));
      }
      root.reset(value);
    } else root = open(outer.get(), leaf, get("rootAccess"), get("rootShare"), true);
    if (!root) return finish("root", status);
    Handle sourceParent;
    if (get("stage")) { sourceParent = open(pin.get(), L"stage", inspect, 7, true); if (!sourceParent) return finish("stage", status); }
    auto source = open(sourceParent ? sourceParent.get() : pin.get(), L"source", get("sourceAccess"), get("sourceShare"), false);
    if (!source) return finish("source", status);
    Handle destination;
    if (get("destination")) { destination = open(pin.get(), L"target", inspect | FILE_READ_DATA, get("destination") == 1 ? 7 : 3, false); if (!destination) return finish("destination", status); }
    const std::wstring name = L"target";
    // Class 10 uses BOOLEAN ReplaceIfExists in the first byte; class 65 uses
    // ULONG flags. Value 1 means replace-existing in both, with no POSIX flags.
    const ULONG bytes = static_cast<ULONG>(sizeof(Rename) + name.size() * sizeof(wchar_t));
    std::vector<uint64_t> buffer((bytes + 7) / 8);
    const auto info = reinterpret_cast<Rename*>(buffer.data());
    info->flags = 1; info->root = root.get(); info->bytes = static_cast<ULONG>(name.size() * sizeof(wchar_t)); memcpy(info->name, name.data(), info->bytes);
    IO_STATUS_BLOCK io{};
    status = set(source.get(), &io, info, bytes, static_cast<FILE_INFORMATION_CLASS>(get("informationClass")));
    return finish("rename", status);
  });
}
}
NAPI_MODULE_INIT() { save_native::expose(env, exports, "probe", probe); return exports; }
