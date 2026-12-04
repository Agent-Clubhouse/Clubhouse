// Windows-only handle primitives. No privilege adjustment or pathname fallback.
#include "napi-util.h"
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <winternl.h>
#include <aclapi.h>
#include <winioctl.h>
#include <unordered_map>
#include <memory>
#include <limits>
#include <algorithm>

using namespace save_native;
namespace {
struct OwnedHandle { HANDLE value; bool sacl; ACCESS_MASK access; std::wstring openedName; std::string parentIdentity, publicationDirectoryIdentity; };
struct State { std::unordered_map<int, OwnedHandle> handles; int next = 1; };
State& state(napi_env env) { void* value; check(napi_get_instance_data(env, &value)); if (!value) throw Failure{"EIO", "native_state"}; return *static_cast<State*>(value); }
const char* error_code(DWORD code) {
  switch (code) {
    case ERROR_FILE_NOT_FOUND: case ERROR_PATH_NOT_FOUND: return "ENOENT";
    case ERROR_ALREADY_EXISTS: case ERROR_FILE_EXISTS: return "EEXIST";
    case ERROR_ACCESS_DENIED: case ERROR_PRIVILEGE_NOT_HELD: case ERROR_SHARING_VIOLATION: return "EACCES";
    case ERROR_DISK_FULL: case ERROR_HANDLE_DISK_FULL: return "ENOSPC";
    case ERROR_NOT_SUPPORTED: case ERROR_INVALID_FUNCTION: return "ENOTSUP";
    case ERROR_DIRECTORY: return "ENOTDIR"; case ERROR_DIR_NOT_EMPTY: return "ENOTEMPTY";
    case ERROR_CANT_ACCESS_FILE: case ERROR_REPARSE_TAG_INVALID: return "ELOOP";
    case ERROR_INVALID_PARAMETER: case ERROR_INVALID_NAME: return "EINVAL";
    case ERROR_MORE_DATA: case ERROR_INSUFFICIENT_BUFFER: return "E2BIG";
    default: return "EIO";
  }
}
void win_check(bool success, const char* operation) { if (!success) throw Failure{error_code(GetLastError()), operation}; }
template<class T> T nt(const char* name) { auto address = GetProcAddress(GetModuleHandleW(L"ntdll.dll"), name); if (!address) throw Failure{"ENOTSUP", "native_api"}; return reinterpret_cast<T>(address); }
using NtCreate = NTSTATUS (NTAPI*)(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK, PLARGE_INTEGER, ULONG, ULONG, ULONG, ULONG, PVOID, ULONG);
using NtQuery = NTSTATUS (NTAPI*)(HANDLE, PIO_STATUS_BLOCK, PVOID, ULONG, FILE_INFORMATION_CLASS);
using NtSet = NTSTATUS (NTAPI*)(HANDLE, PIO_STATUS_BLOCK, PVOID, ULONG, FILE_INFORMATION_CLASS);
using NtFlush = NTSTATUS (NTAPI*)(HANDLE, ULONG, PVOID, ULONG, PIO_STATUS_BLOCK);
void nt_check(NTSTATUS status, const char* operation) { if (status < 0) { const auto code = nt<ULONG (NTAPI*)(NTSTATUS)>("RtlNtStatusToDosError")(status); throw Failure{error_code(code), operation}; } }
OwnedHandle& held(napi_env env, int id) { auto& handles = state(env).handles; const auto found = handles.find(id); if (found == handles.end()) throw Failure{"EINVAL", "retired_handle"}; return found->second; }
int adopt(napi_env env, const OwnedHandle& handle) {
  try { auto& s = state(env); if (s.handles.size() >= 2048 || s.next == INT32_MAX) throw Failure{"E2BIG", "native_handles"}; const int id = s.next++; s.handles.emplace(id, handle); return id; }
  catch (...) { CloseHandle(handle.value); throw; }
}
std::wstring wide(napi_env env, napi_value value, size_t maximum = 32767) {
  size_t length = 0; check(napi_get_value_string_utf16(env, value, nullptr, 0, &length)); if (length > maximum) throw Failure{"E2BIG", "native_name"};
  std::vector<char16_t> data(length + 1); size_t written; check(napi_get_value_string_utf16(env, value, data.data(), data.size(), &written));
  std::wstring result; for (size_t i = 0; i < written; ++i) { const auto c = data[i]; if (!c) throw Failure{"EINVAL", "native_name"}; if (c >= 0xd800 && c <= 0xdbff) { if (i + 1 >= written || data[i + 1] < 0xdc00 || data[i + 1] > 0xdfff) throw Failure{"EINVAL", "native_name"}; result.push_back(c); result.push_back(data[++i]); } else { if (c >= 0xdc00 && c <= 0xdfff) throw Failure{"EINVAL", "native_name"}; result.push_back(c); } } return result;
}
napi_value wide_value(napi_env env, const wchar_t* data, size_t length) { napi_value result; check(napi_create_string_utf16(env, reinterpret_cast<const char16_t*>(data), length, &result)); return result; }
std::wstring leaf(napi_env env, napi_value value) { auto result = wide(env, value, 255); if (result.empty() || result == L"." || result == L".." || result.find_first_of(L"\\/:") != std::wstring::npos || result.back() == L'.' || result.back() == L' ') throw Failure{"EINVAL", "native_component"}; return result; }
struct CloseHandleDeleter { void operator()(void* value) const { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); } };
// Read names from the held object. Only the last component is ever used for a relative rename.
std::wstring primary_name(HANDLE handle) {
  const auto required = GetFinalPathNameByHandleW(handle, nullptr, 0, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  win_check(required != 0, "primary_name"); if (required > 32768) throw Failure{"E2BIG", "primary_name"};
  std::vector<wchar_t> data(required + 1); const auto written = GetFinalPathNameByHandleW(handle, data.data(), static_cast<DWORD>(data.size()), FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  win_check(written != 0, "primary_name"); if (written >= data.size()) throw Failure{"E2BIG", "primary_name_changed"};
  const std::wstring full(data.data(), written); const auto slash = full.find_last_of(L"\\/");
  if (slash == std::wstring::npos || slash + 1 == full.size()) throw Failure{"EINVAL", "primary_name"};
  const auto result = full.substr(slash + 1);
  if (result.size() > 255 || result == L"." || result == L".." || result.find_first_of(L"\\/:") != std::wstring::npos) throw Failure{"EINVAL", "primary_component"};
  return result;
}
bool equal_name(const std::wstring& left, const std::wstring& right) {
  const auto compared = CompareStringOrdinal(left.data(), static_cast<int>(left.size()), right.data(), static_cast<int>(right.size()), TRUE);
  win_check(compared != 0, "name_comparison"); return compared == CSTR_EQUAL;
}
std::wstring short_name(HANDLE handle) {
  IO_STATUS_BLOCK status{}; std::vector<char> data(65536);
  const auto result = nt<NtQuery>("NtQueryInformationFile")(handle, &status, data.data(), static_cast<ULONG>(data.size()), static_cast<FILE_INFORMATION_CLASS>(21));
  if (result == static_cast<NTSTATUS>(0xc0000034L)) return {};
  nt_check(result, "short_name"); if (status.Information < 4 || status.Information > data.size()) throw Failure{"EIO", "short_name"};
  const auto length = *reinterpret_cast<const ULONG*>(data.data());
  if (length % 2 || length > status.Information - 4) throw Failure{"EINVAL", "short_name"};
  return std::wstring(reinterpret_cast<const wchar_t*>(data.data() + 4), length / 2);
}
struct LocalFreeDeleter { void operator()(void* value) const { if (value) LocalFree(value); } };
using LocalMemory = std::unique_ptr<void, LocalFreeDeleter>;
std::vector<char> token_info(TOKEN_INFORMATION_CLASS kind) {
  HANDLE token; if (!OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, TRUE, &token)) { if (GetLastError() != ERROR_NO_TOKEN) win_check(false, "thread_token"); win_check(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token), "process_token"); }
  std::unique_ptr<void, CloseHandleDeleter> owned(token);
  DWORD length = 0; GetTokenInformation(token, kind, nullptr, 0, &length);
  if (!length || length > 65536) throw Failure{"E2BIG", "token_user"};
  std::vector<char> data(length); win_check(GetTokenInformation(token, kind, data.data(), length, &length), "token_user"); return data;
}
std::vector<char> token_user() { return token_info(TokenUser); }
struct Security { LocalMemory memory; PSID owner, group; PACL dacl, sacl; SECURITY_DESCRIPTOR_CONTROL control; bool saclVisible; };
Security security_of(const OwnedHandle& h) {
  PSECURITY_DESCRIPTOR descriptor = nullptr; PSID owner = nullptr, group = nullptr; PACL dacl = nullptr, sacl = nullptr;
  const auto result = GetSecurityInfo(h.value, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION | (h.sacl ? SACL_SECURITY_INFORMATION : 0), &owner, &group, &dacl, &sacl, &descriptor);
  if (result != ERROR_SUCCESS) throw Failure{error_code(result), "security_read"}; LocalMemory memory(descriptor);
  SECURITY_DESCRIPTOR_CONTROL control; DWORD revision; win_check(GetSecurityDescriptorControl(descriptor, &control, &revision), "security_control");
  if (!owner || !group || !IsValidSid(owner) || !IsValidSid(group) || dacl && !IsValidAcl(dacl) || sacl && !IsValidAcl(sacl)) throw Failure{"EINVAL", "security_descriptor"};
  if (!h.sacl) control &= ~(SE_SACL_PRESENT | SE_SACL_DEFAULTED | SE_SACL_AUTO_INHERIT_REQ | SE_SACL_AUTO_INHERITED | SE_SACL_PROTECTED);
  return {std::move(memory), owner, group, dacl, sacl, control, h.sacl};
}
bool trusted_sid(PSID sid, PSID user) {
  if (EqualSid(sid, user)) return true;
  BYTE data[SECURITY_MAX_SID_SIZE]; DWORD length = sizeof(data); if (CreateWellKnownSid(WinLocalSystemSid, nullptr, data, &length) && EqualSid(sid, data)) return true;
  length = sizeof(data); return CreateWellKnownSid(WinBuiltinAdministratorsSid, nullptr, data, &length) && EqualSid(sid, data);
}
bool restricted_acl(const Security& security, bool privateAccess) {
  if (!(security.control & SE_DACL_PRESENT) || !security.dacl) return false;
  const auto user = token_user(); const auto userSid = reinterpret_cast<const TOKEN_USER*>(user.data())->User.Sid;
  for (DWORD i = 0; i < security.dacl->AceCount; ++i) {
    void* value; win_check(GetAce(security.dacl, i, &value), "security_ace"); const auto header = static_cast<ACE_HEADER*>(value);
    if (header->AceFlags & INHERIT_ONLY_ACE) continue;
    if (header->AceType == ACCESS_DENIED_ACE_TYPE) continue;
    if (header->AceType != ACCESS_ALLOWED_ACE_TYPE) return false;
    const auto ace = static_cast<ACCESS_ALLOWED_ACE*>(value); const auto sid = reinterpret_cast<PSID>(const_cast<DWORD*>(&ace->SidStart));
    if (header->AceSize < offsetof(ACCESS_ALLOWED_ACE, SidStart) + 8 || offsetof(ACCESS_ALLOWED_ACE, SidStart) + 8 + static_cast<size_t>(static_cast<const BYTE*>(sid)[1]) * 4 > header->AceSize || !IsValidSid(sid)) throw Failure{"EINVAL", "security_ace"};
    if (!trusted_sid(sid, userSid) && (privateAccess ? ace->Mask != 0 : (ace->Mask & (GENERIC_ALL | GENERIC_WRITE | DELETE | WRITE_DAC | WRITE_OWNER | FILE_DELETE_CHILD | FILE_ADD_FILE | FILE_ADD_SUBDIRECTORY | FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES)) != 0)) return false;
  }
  return true;
}
struct Observation { FILE_ID_INFO id; FILE_BASIC_INFO basic; FILE_STANDARD_INFO standard; FILE_ATTRIBUTE_TAG_INFO tag; BY_HANDLE_FILE_INFORMATION node; std::string identity, witness; };
std::string decimal(LARGE_INTEGER value) { return std::to_string(value.QuadPart); }
std::string hex(const void* value, size_t length) { const char* digits = "0123456789abcdef"; const auto data = static_cast<const BYTE*>(value); std::string result; result.reserve(length * 2); for (size_t i = 0; i < length; ++i) { result += digits[data[i] >> 4]; result += digits[data[i] & 15]; } return result; }
Observation observe(HANDLE h) {
  Observation s{}; win_check(GetFileInformationByHandleEx(h, FileIdInfo, &s.id, sizeof(s.id)), "file_id"); win_check(GetFileInformationByHandleEx(h, FileBasicInfo, &s.basic, sizeof(s.basic)), "file_basic");
  win_check(GetFileInformationByHandleEx(h, FileStandardInfo, &s.standard, sizeof(s.standard)), "file_standard"); win_check(GetFileInformationByHandleEx(h, FileAttributeTagInfo, &s.tag, sizeof(s.tag)), "file_tag"); win_check(GetFileInformationByHandle(h, &s.node), "node_identity");
  s.identity = std::to_string(s.id.VolumeSerialNumber) + ":" + hex(s.id.FileId.Identifier, 16);
  s.witness = s.identity + ":" + decimal(s.basic.CreationTime) + ":" + decimal(s.standard.EndOfFile) + ":" + std::to_string(s.standard.NumberOfLinks) + ":" + std::to_string(s.basic.FileAttributes) + ":" + decimal(s.basic.LastWriteTime) + ":" + decimal(s.basic.ChangeTime);
  return s;
}
bool reparse(const Observation& s) { return (s.basic.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) || s.tag.ReparseTag; }
void no_reparse(HANDLE h) { if (reparse(observe(h))) throw Failure{"ELOOP", "reparse_point"}; }
OwnedHandle open_relative(HANDLE parent, const std::wstring& name, ACCESS_MASK access, bool create, bool directory, bool exclusive, PSECURITY_DESCRIPTOR descriptor = nullptr, bool readSacl = true) {
  const auto parentIdentity = parent ? observe(parent).identity : std::string{};
  UNICODE_STRING unicode{static_cast<USHORT>(name.size() * sizeof(wchar_t)), static_cast<USHORT>(name.size() * sizeof(wchar_t)), const_cast<PWSTR>(name.data())};
  OBJECT_ATTRIBUTES attributes{}; attributes.Length = sizeof(attributes); attributes.RootDirectory = parent; attributes.ObjectName = &unicode; attributes.Attributes = 0x40; attributes.SecurityDescriptor = descriptor;
  IO_STATUS_BLOCK status{}; HANDLE result = INVALID_HANDLE_VALUE;
  // A new directory uses exclusive creation, so no existing reparse point can be followed.
  const ULONG options = 0x20 | (directory ? 0x1 : 0) | (create && directory ? 0 : 0x200000);
  const ULONG share = exclusive ? 0 : FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
  auto call = [&](ACCESS_MASK requested) { return nt<NtCreate>("NtCreateFile")(&result, requested | SYNCHRONIZE, &attributes, &status, nullptr, directory ? FILE_ATTRIBUTE_DIRECTORY : FILE_ATTRIBUTE_NORMAL, share, create ? 2 : 1, options, nullptr, 0); };
  auto code = call(access | (readSacl ? ACCESS_SYSTEM_SECURITY : 0)); bool sacl = readSacl;
  if (readSacl && (code == static_cast<NTSTATUS>(0xc0000061L) || code == static_cast<NTSTATUS>(0xc0000022L))) { sacl = false; code = call(access); }
  nt_check(code, "open_relative");
  try { no_reparse(result); if (directory && !observe(result).standard.Directory) throw Failure{"ENOTDIR", "open_directory"}; return {result, sacl, access, name, parentIdentity, {}}; } catch (...) { CloseHandle(result); throw; }
}
OwnedHandle open_options(napi_env env, HANDLE parent, const std::wstring& name, napi_value options) {
  const bool create = option(env, options, "createExclusive"), directory = option(env, options, "directory"), exclusive = option(env, options, "exclusive");
  napi_value accessValue; check(napi_get_named_property(env, options, "access", &accessValue)); const auto kind = string(env, accessValue, 32);
  ACCESS_MASK access = READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_READ_EA;
  if (kind == "read") access |= FILE_READ_DATA;
  else if (kind == "stage") access |= WRITE_DAC | WRITE_OWNER | FILE_WRITE_ATTRIBUTES;
  else if (kind == "write") access |= FILE_READ_DATA | FILE_WRITE_DATA | FILE_WRITE_ATTRIBUTES | FILE_WRITE_EA | DELETE | WRITE_DAC | WRITE_OWNER;
  else if (kind == "directoryWrite") access |= FILE_LIST_DIRECTORY | FILE_ADD_FILE | FILE_ADD_SUBDIRECTORY | FILE_WRITE_ATTRIBUTES | DELETE;
  else if (kind == "writeCheck") access |= FILE_WRITE_DATA;
  else if (kind == "delete") access |= DELETE | FILE_WRITE_ATTRIBUTES;
  else if (kind != "inspect") throw Failure{"EINVAL", "native_access"};
  if (create && kind != "write" && kind != "directoryWrite" || exclusive && !create) throw Failure{"EINVAL", "native_create"};
  if (!create) return open_relative(parent, name, access, false, directory, false);
  auto user = token_user(); auto sid = reinterpret_cast<TOKEN_USER*>(user.data())->User.Sid;
  EXPLICIT_ACCESSW entries[1]{}; entries[0].grfAccessPermissions = FILE_ALL_ACCESS; entries[0].grfAccessMode = SET_ACCESS; entries[0].grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT; entries[0].Trustee.TrusteeForm = TRUSTEE_IS_SID; entries[0].Trustee.ptstrName = static_cast<LPWSTR>(sid);
  PACL acl = nullptr; const auto aclResult = SetEntriesInAclW(1, entries, nullptr, &acl); if (aclResult) throw Failure{error_code(aclResult), "private_acl"}; LocalMemory memory(acl);
  SECURITY_DESCRIPTOR descriptor; win_check(InitializeSecurityDescriptor(&descriptor, SECURITY_DESCRIPTOR_REVISION), "private_descriptor"); win_check(SetSecurityDescriptorOwner(&descriptor, sid, FALSE), "private_owner"); win_check(SetSecurityDescriptorDacl(&descriptor, TRUE, acl, FALSE), "private_dacl"); win_check(SetSecurityDescriptorControl(&descriptor, SE_DACL_PROTECTED, SE_DACL_PROTECTED), "private_control");
  return open_relative(parent, name, access, true, directory, exclusive, &descriptor);
}
napi_value stat_value(napi_env env, const OwnedHandle& h) {
  const auto s = observe(h.value); auto result = object(env); const auto permissions = security_of(h); const auto user = token_user(), owner = token_info(TokenOwner);
  const auto nodeIno = (static_cast<ULONGLONG>(s.node.nFileIndexHigh) << 32) | s.node.nFileIndexLow;
  auto time = object(env); property(env, time, "creation", text(env, decimal(s.basic.CreationTime))); property(env, time, "access", text(env, decimal(s.basic.LastAccessTime))); property(env, time, "write", text(env, decimal(s.basic.LastWriteTime))); property(env, time, "change", text(env, decimal(s.basic.ChangeTime)));
  property(env, result, "volume", text(env, std::to_string(s.id.VolumeSerialNumber))); property(env, result, "fileId", text(env, hex(s.id.FileId.Identifier, 16))); property(env, result, "kind", text(env, reparse(s) ? "other" : s.standard.Directory ? "directory" : GetFileType(h.value) == FILE_TYPE_DISK ? "file" : "other"));
  property(env, result, "links", number(env, s.standard.NumberOfLinks)); property(env, result, "size", number(env, static_cast<double>(s.standard.EndOfFile.QuadPart))); property(env, result, "attributes", number(env, s.basic.FileAttributes)); property(env, result, "reparseTag", number(env, s.tag.ReparseTag)); property(env, result, "times", time);
  property(env, result, "nodeDev", text(env, std::to_string(s.node.dwVolumeSerialNumber))); property(env, result, "nodeIno", text(env, std::to_string(nodeIno)));
  const auto ms = [](LARGE_INTEGER value) { const auto unixTime = value.QuadPart - 116444736000000000LL; return static_cast<double>(unixTime / 10000000) * 1000 + static_cast<double>(unixTime % 10000000) / 10000; };
  property(env, result, "mtimeMs", number(env, ms(s.basic.LastWriteTime))); property(env, result, "ctimeMs", number(env, ms(s.basic.ChangeTime))); property(env, result, "atimeMs", number(env, ms(s.basic.LastAccessTime))); property(env, result, "birthtimeMs", number(env, ms(s.basic.CreationTime)));
  property(env, result, "identity", text(env, s.identity)); property(env, result, "witness", text(env, s.witness)); property(env, result, "owned", save_native::boolean(env, EqualSid(permissions.owner, reinterpret_cast<const TOKEN_USER*>(user.data())->User.Sid) || EqualSid(permissions.owner, reinterpret_cast<const TOKEN_OWNER*>(owner.data())->Owner)));
  property(env, result, "privateAccess", save_native::boolean(env, restricted_acl(permissions, true))); property(env, result, "safeParent", save_native::boolean(env, restricted_acl(permissions, false))); return result;
}
#define SAVE_NATIVE_CALLBACK(name, count, ...) static napi_value name(napi_env env, napi_callback_info info) { return call(env, [&]() -> napi_value { Arguments a(env, info, count); __VA_ARGS__ }); }
SAVE_NATIVE_CALLBACK(openRoot, 2,
  const auto root = wide(env, a[0], 3); if (root.size() != 3 || root[1] != L':' || root[2] != L'\\' || !(root[0] >= L'A' && root[0] <= L'Z' || root[0] >= L'a' && root[0] <= L'z')) throw Failure{"ENOTSUP", "local_drive_required"};
  wchar_t device[32768]; const std::wstring drive = root.substr(0, 2); win_check(QueryDosDeviceW(drive.c_str(), device, 32768), "drive_identity"); const std::wstring mapped(device), prefix = L"\\Device\\HarddiskVolume";
  if (mapped.compare(0, prefix.size(), prefix) || mapped.size() == prefix.size() || mapped.find_first_not_of(L"0123456789", prefix.size()) != std::wstring::npos || GetDriveTypeW(root.c_str()) != DRIVE_FIXED) throw Failure{"ENOTSUP", "local_drive_required"};
  napi_value access; check(napi_get_named_property(env, a[1], "access", &access)); if (string(env, access, 32) != "inspect" || option(env, a[1], "createExclusive") || option(env, a[1], "exclusive")) throw Failure{"EINVAL", "root_options"};
  const auto h = open_options(env, nullptr, L"\\??\\" + root, a[1]);
  try { wchar_t name[64]; win_check(GetVolumeInformationByHandleW(h.value, nullptr, 0, nullptr, nullptr, nullptr, name, 64), "filesystem"); if (wcscmp(name, L"NTFS")) throw Failure{"ENOTSUP", "ntfs_required"}; } catch (...) { CloseHandle(h.value); throw; }
  return number(env, adopt(env, h));
)
bool stage_directory_name(const std::wstring& name) {
  const std::wstring prefix = L".clubhouse-save-";
  if (name.size() != prefix.size() + 36 || name.compare(0, prefix.size(), prefix)) return false;
  for (size_t i = 0; i < 36; ++i) { const auto c = name[prefix.size() + i]; if (i == 8 || i == 13 || i == 18 || i == 23) { if (c != L'-') return false; } else if (!(c >= L'0' && c <= L'9' || c >= L'a' && c <= L'f')) return false; }
  return true;
}
SAVE_NATIVE_CALLBACK(openRelative, 3,
  const auto name = leaf(env, a[1]); const auto& parent = held(env, a.fd(0)); no_reparse(parent.value);
  auto h = open_options(env, parent.value, name, a[2]);
  try {
    // Only an exclusively created content handle in an owned private stage may cross into its pinned parent.
    if (option(env, a[2], "createExclusive") && option(env, a[2], "exclusive") && name == L"content" && stage_directory_name(parent.openedName) && !parent.parentIdentity.empty()) {
      const auto permissions = security_of(parent); const auto user = token_user();
      if (!(permissions.control & SE_DACL_PROTECTED) || !EqualSid(permissions.owner, reinterpret_cast<const TOKEN_USER*>(user.data())->User.Sid) || !restricted_acl(permissions, true)) throw Failure{"EACCES", "stage_parent_permissions"};
      h.publicationDirectoryIdentity = parent.parentIdentity;
    }
  } catch (...) { CloseHandle(h.value); throw; }
  return number(env, adopt(env, h));
)
SAVE_NATIVE_CALLBACK(closeHandle, 1, auto& handles = state(env).handles; const auto& h = held(env, a.fd(0)); win_check(CloseHandle(h.value), "close"); handles.erase(a.fd(0)); return nothing(env);)
SAVE_NATIVE_CALLBACK(statHandle, 1, return stat_value(env, held(env, a.fd(0)));)
SAVE_NATIVE_CALLBACK(statRelative, 2, const auto name = leaf(env, a[1]); const auto h = open_relative(held(env, a.fd(0)).value, name, READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_READ_EA, false, false, false); try { auto result = stat_value(env, h); CloseHandle(h.value); return result; } catch (...) { CloseHandle(h.value); throw; })
SAVE_NATIVE_CALLBACK(readSecurity, 2,
  const auto maximum = integer(env, a[1], 256 * 1024); const auto s = security_of(held(env, a.fd(0))); const size_t total = GetLengthSid(s.owner) + GetLengthSid(s.group) + (s.dacl ? s.dacl->AclSize : 0) + (s.sacl ? s.sacl->AclSize : 0); if (total > maximum) throw Failure{"E2BIG", "security_size"};
  auto result = object(env); property(env, result, "owner", bytes(env, s.owner, GetLengthSid(s.owner))); property(env, result, "group", bytes(env, s.group, GetLengthSid(s.group))); property(env, result, "dacl", s.dacl ? bytes(env, s.dacl, s.dacl->AclSize) : ([&]() { napi_value value; check(napi_get_null(env, &value)); return value; })()); property(env, result, "sacl", s.saclVisible && s.sacl ? bytes(env, s.sacl, s.sacl->AclSize) : ([&]() { napi_value value; check(napi_get_null(env, &value)); return value; })()); property(env, result, "control", number(env, s.control)); property(env, result, "saclVisible", save_native::boolean(env, s.saclVisible)); return result;
)
SAVE_NATIVE_CALLBACK(streams, 2,
  const auto maximum = integer(env, a[1], 256); std::vector<char> buffer(1024 * 1024); win_check(GetFileInformationByHandleEx(held(env, a.fd(0)).value, FileStreamInfo, buffer.data(), static_cast<DWORD>(buffer.size())), "streams");
  auto result = object(env); napi_value names; check(napi_create_array(env, &names)); size_t offset = 0, count = 0;
  for (;;) { if (offset + offsetof(FILE_STREAM_INFO, StreamName) > buffer.size() || count >= maximum) throw Failure{"E2BIG", "streams"}; const auto entry = reinterpret_cast<FILE_STREAM_INFO*>(buffer.data() + offset); const auto length = entry->StreamNameLength; if (length % 2 || offset + offsetof(FILE_STREAM_INFO, StreamName) + length > buffer.size()) throw Failure{"EINVAL", "streams"}; check(napi_set_element(env, names, static_cast<uint32_t>(count++), wide_value(env, entry->StreamName, length / 2))); if (!entry->NextEntryOffset) break; if (entry->NextEntryOffset < offsetof(FILE_STREAM_INFO, StreamName) + length || entry->NextEntryOffset % 8) throw Failure{"EINVAL", "streams"}; offset += entry->NextEntryOffset; }
  property(env, result, "complete", save_native::boolean(env, true)); property(env, result, "names", names); return result;
)
SAVE_NATIVE_CALLBACK(extras, 1,
  const auto handle = held(env, a.fd(0)); const auto h = handle.value; IO_STATUS_BLOCK status{}; ULONG eaSize = 0;
  nt_check(nt<NtQuery>("NtQueryInformationFile")(h, &status, &eaSize, sizeof(eaSize), static_cast<FILE_INFORMATION_CLASS>(7)), "extended_attributes"); if (status.Information != sizeof(eaSize)) throw Failure{"EIO", "extended_attributes"};
  const auto primary = primary_name(h); const auto alias = short_name(h);
  FILE_OBJECTID_BUFFER objectId{}; DWORD returned; const bool hasObject = DeviceIoControl(h, FSCTL_GET_OBJECT_ID, nullptr, 0, &objectId, sizeof(objectId), &returned, nullptr);
  if (!hasObject && GetLastError() != ERROR_OBJECT_NOT_FOUND && GetLastError() != ERROR_FILE_NOT_FOUND) win_check(false, "object_id");
  auto result = object(env); property(env, result, "eaBytes", number(env, eaSize)); property(env, result, "shortName", wide_value(env, alias.data(), alias.size())); property(env, result, "objectId", save_native::boolean(env, hasObject));
  property(env, result, "primaryName", wide_value(env, primary.data(), primary.size())); property(env, result, "requestedPrimary", save_native::boolean(env, equal_name(handle.openedName, primary))); return result;
)

std::vector<char> binary_property(napi_env env, napi_value value, const char* name, bool nullable = false) {
  napi_value item; check(napi_get_named_property(env, value, name, &item)); napi_valuetype type; check(napi_typeof(env, item, &type)); if (nullable && type == napi_null) return {};
  void* data; size_t length; check(napi_get_buffer_info(env, item, &data, &length)); if (length > 256 * 1024) throw Failure{"E2BIG", "security_size"}; const auto first = static_cast<char*>(data); return std::vector<char>(first, first + length);
}
SAVE_NATIVE_CALLBACK(setSecurity, 2,
  const auto h = held(env, a.fd(0)); const auto owner = binary_property(env, a[1], "owner"), group = binary_property(env, a[1], "group"), dacl = binary_property(env, a[1], "dacl", true); const bool visible = option(env, a[1], "saclVisible");
  if (visible && !h.sacl) throw Failure{"EACCES", "sacl_not_granted"}; const auto sacl = visible ? binary_property(env, a[1], "sacl", true) : std::vector<char>{};
  napi_value controlValue; check(napi_get_named_property(env, a[1], "control", &controlValue)); const auto control = static_cast<SECURITY_DESCRIPTOR_CONTROL>(integer(env, controlValue, UINT16_MAX));
  // Keep the named, pre-write refusal for an absent DACL.
  if (!(control & SE_DACL_PRESENT)) throw Failure{"ENOTSUP", "security_absent_acl"};
  // Validate bounded buffers before APIs which inspect variable-length SID/ACL headers.
  auto sid = [](const std::vector<char>& value) -> PSID { if (value.size() < 8 || static_cast<size_t>(8 + static_cast<BYTE>(value[1]) * 4) != value.size() || !IsValidSid(const_cast<char*>(value.data()))) throw Failure{"EINVAL", "security_sid"}; return const_cast<char*>(value.data()); };
  auto acl = [](const std::vector<char>& value) -> PACL { if (value.empty()) return nullptr; if (value.size() < sizeof(ACL)) throw Failure{"EINVAL", "security_acl"}; auto result = reinterpret_cast<PACL>(const_cast<char*>(value.data())); if (result->AclSize != value.size() || !IsValidAcl(result)) throw Failure{"EINVAL", "security_acl"}; return result; };
  SECURITY_DESCRIPTOR descriptor; win_check(InitializeSecurityDescriptor(&descriptor, SECURITY_DESCRIPTOR_REVISION), "security_init"); win_check(SetSecurityDescriptorOwner(&descriptor, sid(owner), control & SE_OWNER_DEFAULTED), "security_owner"); win_check(SetSecurityDescriptorGroup(&descriptor, sid(group), control & SE_GROUP_DEFAULTED), "security_group"); win_check(SetSecurityDescriptorDacl(&descriptor, control & SE_DACL_PRESENT, acl(dacl), control & SE_DACL_DEFAULTED), "security_dacl");
  SECURITY_INFORMATION mask = OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION | (control & SE_DACL_PROTECTED ? PROTECTED_DACL_SECURITY_INFORMATION : UNPROTECTED_DACL_SECURITY_INFORMATION);
  SECURITY_DESCRIPTOR_CONTROL relevant = SE_DACL_PROTECTED | SE_DACL_AUTO_INHERIT_REQ | SE_DACL_AUTO_INHERITED;
  if (visible) { win_check(SetSecurityDescriptorSacl(&descriptor, control & SE_SACL_PRESENT, acl(sacl), control & SE_SACL_DEFAULTED), "security_sacl"); mask |= SACL_SECURITY_INFORMATION | (control & SE_SACL_PROTECTED ? PROTECTED_SACL_SECURITY_INFORMATION : UNPROTECTED_SACL_SECURITY_INFORMATION); relevant |= SE_SACL_PROTECTED | SE_SACL_AUTO_INHERIT_REQ | SE_SACL_AUTO_INHERITED; }
  win_check(SetSecurityDescriptorControl(&descriptor, relevant, control & relevant), "security_control"); win_check(SetKernelObjectSecurity(h.value, mask, &descriptor), "security_write");
  return number(env, mask); // Exact requested mask lets ordinary-token kernel proof verify no SACL write.
)
LARGE_INTEGER time_property(napi_env env, napi_value value, const char* name) {
  napi_value item; check(napi_get_named_property(env, value, name, &item)); const auto encoded = string(env, item, 19);
  if (encoded.empty() || encoded.find_first_not_of("0123456789") != std::string::npos) throw Failure{"EINVAL", "native_time"};
  try { size_t parsed; const auto result = std::stoll(encoded, &parsed); if (parsed != encoded.size()) throw Failure{"EINVAL", "native_time"}; LARGE_INTEGER time{}; time.QuadPart = static_cast<LONGLONG>(result); return time; } catch (...) { throw Failure{"EINVAL", "native_time"}; }
}
SAVE_NATIVE_CALLBACK(setBasicInfo, 3,
  FILE_BASIC_INFO basic{}; basic.FileAttributes = static_cast<DWORD>(integer(env, a[1], UINT32_MAX));
  const DWORD allowed = FILE_ATTRIBUTE_READONLY | FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM | FILE_ATTRIBUTE_ARCHIVE | FILE_ATTRIBUTE_NORMAL | FILE_ATTRIBUTE_TEMPORARY | FILE_ATTRIBUTE_NOT_CONTENT_INDEXED;
  if (!basic.FileAttributes || basic.FileAttributes & ~allowed) throw Failure{"ENOTSUP", "file_attributes"};
  basic.CreationTime = time_property(env, a[2], "creation"); basic.LastAccessTime = time_property(env, a[2], "access"); basic.LastWriteTime = time_property(env, a[2], "write");
  win_check(SetFileInformationByHandle(held(env, a.fd(0)).value, FileBasicInfo, &basic, sizeof(basic)), "basic_write"); return nothing(env);
)
SAVE_NATIVE_CALLBACK(readHandle, 3,
  const auto handle = held(env, a.fd(0)); const auto h = handle.value; if (handle.access & FILE_WRITE_ATTRIBUTES) { const FILETIME frozen{0xffffffff, 0xffffffff}; win_check(SetFileTime(h, nullptr, &frozen, nullptr), "suppress_access_updates"); } LARGE_INTEGER offset{}; offset.QuadPart = integer(env, a[1], 8 * 1024 * 1024); const auto maximum = static_cast<DWORD>(integer(env, a[2], 262144)); std::vector<char> data(maximum ? maximum : 1); DWORD count;
  win_check(SetFilePointerEx(h, offset, nullptr, FILE_BEGIN), "read_offset"); win_check(ReadFile(h, data.data(), maximum, &count, nullptr), "read"); return bytes(env, data.data(), count);
)
SAVE_NATIVE_CALLBACK(writeHandle, 3,
  const auto h = held(env, a.fd(0)).value; LARGE_INTEGER offset{}; offset.QuadPart = integer(env, a[1], 8 * 1024 * 1024); void* data; size_t length; check(napi_get_buffer_info(env, a[2], &data, &length));
  if (length > 262144 || offset.QuadPart + length > 8 * 1024 * 1024) throw Failure{"E2BIG", "write_size"}; DWORD count; win_check(SetFilePointerEx(h, offset, nullptr, FILE_BEGIN), "write_offset"); win_check(WriteFile(h, data, static_cast<DWORD>(length), &count, nullptr), "write"); return number(env, count);
)
SAVE_NATIVE_CALLBACK(flushHandle, 1,
  const auto h = held(env, a.fd(0)).value; IO_STATUS_BLOCK status{}; nt_check(nt<NtFlush>("NtFlushBuffersFileEx")(h, 0, nullptr, 0, &status), "flush"); return nothing(env);
)
SAVE_NATIVE_CALLBACK(readDirectory, 2,
  const auto maximum = integer(env, a[1], 4096); std::vector<char> data(65536); napi_value result; check(napi_create_array(env, &result)); size_t count = 0; bool restart = true;
  for (;;) {
    const bool success = GetFileInformationByHandleEx(held(env, a.fd(0)).value, restart ? FileIdBothDirectoryRestartInfo : FileIdBothDirectoryInfo, data.data(), static_cast<DWORD>(data.size())); restart = false;
    if (!success) { if (GetLastError() == ERROR_NO_MORE_FILES) break; win_check(false, "directory_read"); }
    size_t offset = 0;
    for (;;) {
      if (offset + offsetof(FILE_ID_BOTH_DIR_INFO, FileName) > data.size()) throw Failure{"EINVAL", "directory_entry"}; const auto entry = reinterpret_cast<FILE_ID_BOTH_DIR_INFO*>(data.data() + offset); const auto length = entry->FileNameLength;
      if (length % 2 || offset + offsetof(FILE_ID_BOTH_DIR_INFO, FileName) + length > data.size()) throw Failure{"EINVAL", "directory_entry"};
      if (!(length == 2 && entry->FileName[0] == L'.' || length == 4 && entry->FileName[0] == L'.' && entry->FileName[1] == L'.')) { if (count >= static_cast<size_t>(maximum)) throw Failure{"E2BIG", "directory_size"}; check(napi_set_element(env, result, static_cast<uint32_t>(count++), wide_value(env, entry->FileName, length / 2))); }
      if (!entry->NextEntryOffset) break; if (entry->NextEntryOffset < offsetof(FILE_ID_BOTH_DIR_INFO, FileName) + length || entry->NextEntryOffset % 8) throw Failure{"EINVAL", "directory_entry"}; offset += entry->NextEntryOffset;
    }
  }
  return result;
)
struct RelativeRenameInformation { BOOLEAN replace; HANDLE directory; ULONG nameBytes; WCHAR name[1]; };
static_assert(offsetof(RelativeRenameInformation, directory) == offsetof(FILE_RENAME_INFO, RootDirectory));
static_assert(offsetof(RelativeRenameInformation, name) == offsetof(FILE_RENAME_INFO, FileName));
static_assert(alignof(RelativeRenameInformation) <= alignof(uint64_t));
SAVE_NATIVE_CALLBACK(renameHandle, 5,
  auto& handle = held(env, a.fd(0)); const auto h = handle.value, directory = held(env, a.fd(1)).value; auto name = leaf(env, a[2]); const auto expected = string(env, a[3]); const auto source = observe(h);
  if (source.witness != expected || source.standard.Directory || source.standard.NumberOfLinks != 1 || reparse(source)) throw Failure{"EACCES", "rename_source_changed"};
  const auto destination = observe(directory); if (!destination.standard.Directory || reparse(destination)) throw Failure{"ELOOP", "rename_directory"};
  if (handle.parentIdentity != destination.identity && (handle.publicationDirectoryIdentity.empty() || handle.publicationDirectoryIdentity != destination.identity)) throw Failure{"EACCES", "rename_directory_boundary"};
  auto newParentIdentity = destination.identity;
  // The kernel opens the rename destination itself. A DELETE/data-access root
  // handle can conflict with that internal open even when it shares DELETE.
  // An empty relative name reopens that held object; NT does not accept "." here.
  // Pin a separate, minimum-rights directory handle without asking for SACL access.
  const auto root = open_relative(directory, L"", FILE_TRAVERSE | FILE_READ_ATTRIBUTES, false, true, false, nullptr, false);
  std::unique_ptr<void, CloseHandleDeleter> rootLease(root.value);
  if (observe(root.value).identity != destination.identity) throw Failure{"EACCES", "rename_directory_changed"};
  napi_valuetype type; check(napi_typeof(env, a[4], &type)); const bool absent = type == napi_null; std::wstring expectedAlias;
  if (!absent) { const auto target = open_relative(directory, name, FILE_READ_ATTRIBUTES, false, false, false); try { const auto seen = observe(target.value); if (seen.witness != string(env, a[4]) || seen.standard.Directory || seen.standard.NumberOfLinks != 1 || reparse(seen)) throw Failure{"EACCES", "rename_target_changed"}; name = primary_name(target.value); expectedAlias = short_name(target.value); CloseHandle(target.value); } catch (...) { CloseHandle(target.value); throw; } }
  // The NT structure is naturally aligned; length is in bytes, with no terminator assumption.
  const auto bytes = sizeof(RelativeRenameInformation) + name.size() * sizeof(wchar_t);
  std::vector<uint64_t> data((bytes + sizeof(uint64_t) - 1) / sizeof(uint64_t)); auto info = reinterpret_cast<RelativeRenameInformation*>(data.data());
  info->replace = !absent; info->directory = root.value; info->nameBytes = static_cast<ULONG>(name.size() * sizeof(wchar_t)); memcpy(info->name, name.data(), info->nameBytes);
  IO_STATUS_BLOCK status{};
  nt_check(nt<NtSet>("NtSetInformationFile")(h, &status, info, static_cast<ULONG>(bytes), static_cast<FILE_INFORMATION_CLASS>(10)), "rename");
  handle.parentIdentity = std::move(newParentIdentity); handle.publicationDirectoryIdentity.clear(); handle.openedName = std::move(name);
  if (!absent && (primary_name(h) != handle.openedName || short_name(h) != expectedAlias)) throw Failure{"EIO", "rename_name_preservation_unconfirmed"};
  return nothing(env);
)
SAVE_NATIVE_CALLBACK(unlinkHandle, 3,
  const auto h = held(env, a.fd(0)).value; const auto expected = string(env, a[1]); bool directory; check(napi_get_value_bool(env, a[2], &directory)); const auto seen = observe(h);
  if (seen.identity != expected || reparse(seen) || directory != static_cast<bool>(seen.standard.Directory) || !directory && seen.standard.NumberOfLinks != 1) throw Failure{"EACCES", "unlink_identity_changed"};
  // Clear readonly only on the verified owned stage/journal handle, never on an original.
  if (seen.basic.FileAttributes & FILE_ATTRIBUTE_READONLY) { FILE_BASIC_INFO basic{}; basic.FileAttributes = seen.basic.FileAttributes & ~FILE_ATTRIBUTE_READONLY; if (!basic.FileAttributes) basic.FileAttributes = FILE_ATTRIBUTE_NORMAL; win_check(SetFileInformationByHandle(h, FileBasicInfo, &basic, sizeof(basic)), "cleanup_readonly"); }
  FILE_DISPOSITION_INFO disposition{TRUE}; win_check(SetFileInformationByHandle(h, FileDispositionInfo, &disposition, sizeof(disposition)), "unlink"); return nothing(env);
)
#undef SAVE_NATIVE_CALLBACK
}
napi_value InitWindows(napi_env env) {
  return call(env, [&]() {
    auto owned = std::make_unique<State>(); check(napi_set_instance_data(env, owned.get(), [](napi_env, void* value, void*) { const auto s = static_cast<State*>(value); for (const auto& entry : s->handles) CloseHandle(entry.second.value); delete s; }, nullptr)); owned.release();
    auto result = object(env);
#define EXPORT(name, function) expose(env, result, name, function)
    EXPORT("openRoot", openRoot); EXPORT("openRelative", openRelative); EXPORT("close", closeHandle); EXPORT("stat", statHandle); EXPORT("statRelative", statRelative);
    EXPORT("security", readSecurity); EXPORT("streams", streams); EXPORT("extras", extras); EXPORT("setSecurity", setSecurity); EXPORT("setBasicInfo", setBasicInfo);
    EXPORT("read", readHandle); EXPORT("write", writeHandle); EXPORT("flushFile", flushHandle); EXPORT("flushDirectory", flushHandle); EXPORT("readDirectory", readDirectory); EXPORT("rename", renameHandle); EXPORT("unlink", unlinkHandle);
#undef EXPORT
    return result;
  });
}
