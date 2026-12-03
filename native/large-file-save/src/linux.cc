#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include "napi-util.h"
#include <cerrno>
#include <fcntl.h>
#include <unistd.h>
#include <dirent.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <sys/xattr.h>
#include <sys/ioctl.h>
#include <sys/syscall.h>
#include <linux/fs.h>

using namespace save_native;
namespace {
const char* error_code(int code) {
  switch (code) {
    case ENOENT: return "ENOENT"; case EEXIST: return "EEXIST"; case ELOOP: return "ELOOP";
    case EACCES: return "EACCES"; case EPERM: return "EPERM"; case ENOTDIR: return "ENOTDIR";
    case ENOSYS: return "ENOSYS"; case ENOTSUP: return "ENOTSUP"; case EINVAL: return "EINVAL";
    case ENOSPC: return "ENOSPC"; case EDQUOT: return "EDQUOT"; case ENOTEMPTY: return "ENOTEMPTY";
    case ERANGE: return "ERANGE"; case E2BIG: return "E2BIG"; default: return "EIO";
  }
}
void system_check(bool success, const char* operation) { if (!success) throw Failure{error_code(errno), operation}; }
std::string ns(const statx_timestamp& time) {
  __int128 value = static_cast<__int128>(time.tv_sec) * 1000000000 + time.tv_nsec;
  const bool negative = value < 0; if (negative) value = -value;
  std::string result; do { result.insert(result.begin(), static_cast<char>('0' + value % 10)); value /= 10; } while (value);
  return negative ? "-" + result : result;
}
double ms(const statx_timestamp& time) { return static_cast<double>(time.tv_sec) * 1000 + static_cast<double>(time.tv_nsec) / 1000000; }
struct FileStat { struct statx data; std::string id, witness; };
FileStat observe(int directory, const char* name, bool descriptor = false) {
  FileStat result{};
  system_check(::statx(directory, name, AT_SYMLINK_NOFOLLOW | (descriptor ? AT_EMPTY_PATH : 0), STATX_BASIC_STATS | STATX_BTIME, &result.data) == 0, "statx");
  const auto& s = result.data;
  if ((s.stx_mask & STATX_BASIC_STATS) != STATX_BASIC_STATS) throw Failure{"ENOTSUP", "incomplete_statx"};
  result.id = std::to_string(makedev(s.stx_dev_major, s.stx_dev_minor)) + ":" + std::to_string(s.stx_ino) + ":" + ((s.stx_mask & STATX_BTIME) ? ns(s.stx_btime) : "unavailable");
  result.witness = result.id + ":" + std::to_string(s.stx_mode) + ":" + std::to_string(s.stx_uid) + ":" + std::to_string(s.stx_gid) + ":" + std::to_string(s.stx_nlink) + ":" + std::to_string(s.stx_size) + ":" + ns(s.stx_mtime) + ":" + ns(s.stx_ctime) + ":" + std::to_string(s.stx_attributes);
  return result;
}
napi_value stat_value(napi_env env, const FileStat& observed) {
  const auto& s = observed.data; auto result = object(env);
  property(env, result, "dev", text(env, std::to_string(makedev(s.stx_dev_major, s.stx_dev_minor))));
  property(env, result, "ino", text(env, std::to_string(s.stx_ino)));
  property(env, result, "rdev", text(env, std::to_string(makedev(s.stx_rdev_major, s.stx_rdev_minor))));
  property(env, result, "size", number(env, s.stx_size)); property(env, result, "mode", number(env, s.stx_mode));
  property(env, result, "uid", number(env, s.stx_uid)); property(env, result, "gid", number(env, s.stx_gid));
  property(env, result, "nlink", number(env, s.stx_nlink)); property(env, result, "blksize", number(env, s.stx_blksize)); property(env, result, "blocks", number(env, s.stx_blocks));
  property(env, result, "kind", text(env, S_ISREG(s.stx_mode) ? "file" : S_ISDIR(s.stx_mode) ? "directory" : S_ISLNK(s.stx_mode) ? "symlink" : "other"));
  property(env, result, "mtimeMs", number(env, ms(s.stx_mtime))); property(env, result, "ctimeMs", number(env, ms(s.stx_ctime))); property(env, result, "atimeMs", number(env, ms(s.stx_atime)));
  property(env, result, "birthtimeMs", number(env, (s.stx_mask & STATX_BTIME) ? ms(s.stx_btime) : 0));
  property(env, result, "mtimeNs", text(env, ns(s.stx_mtime))); property(env, result, "ctimeNs", text(env, ns(s.stx_ctime)));
  property(env, result, "hasBirthtime", boolean(env, s.stx_mask & STATX_BTIME)); property(env, result, "identity", text(env, observed.id)); property(env, result, "witness", text(env, observed.witness));
  return result;
}
#define CALLBACK(name, count, ...) static napi_value name(napi_env env, napi_callback_info info) { return call(env, [&]() -> napi_value { Arguments a(env, info, count); __VA_ARGS__ }); }
CALLBACK(openAt, 3,
  napi_valuetype type; check(napi_typeof(env, a[0], &type)); const bool root = type == napi_null;
  auto name = root ? string(env, a[1], 1) : component(env, a[1]);
  const bool directory = option(env, a[2], "directory"), write = option(env, a[2], "write"), create = option(env, a[2], "createExclusive");
  if (root && (name != "/" || !directory || write || create) || directory && create) throw Failure{"EINVAL", "openat_options"};
  const int flags = O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK | ((write || create) ? O_RDWR : O_RDONLY) | (directory ? O_DIRECTORY : 0) | (create ? O_CREAT | O_EXCL : 0);
  const int fd = ::openat(root ? AT_FDCWD : a.fd(0), name.c_str(), flags, 0600);
  system_check(fd >= 0, "openat"); try { return number(env, fd); } catch (...) { ::close(fd); throw; }
)
CALLBACK(closeFd, 1, const int result = ::close(a.fd(0)); system_check(result == 0 || errno == EINTR, "close"); return nothing(env);)
CALLBACK(statFd, 1, return stat_value(env, observe(a.fd(0), "", true));)
CALLBACK(statAt, 2, const auto name = component(env, a[1]); return stat_value(env, observe(a.fd(0), name.c_str()));)
CALLBACK(fileFlags, 1,
  int flags = 0; system_check(::ioctl(a.fd(0), FS_IOC_GETFLAGS, &flags) == 0, "file_flags");
  struct fsxattr extended{}; system_check(::ioctl(a.fd(0), FS_IOC_FSGETXATTR, &extended) == 0, "inode_attributes");
  // Project quotas and allocation/inheritance policy are not POSIX xattrs. Refuse instead of
  // silently assigning the replacement to a different quota or dropping an inode policy.
  if ((extended.fsx_xflags & ~FS_XFLAG_HASATTR) || extended.fsx_projid || extended.fsx_extsize || extended.fsx_cowextsize) throw Failure{"ENOTSUP", "inode_attributes"};
  return number(env, static_cast<uint32_t>(flags));
)
CALLBACK(listXattrs, 2,
  const int fd = a.fd(0); const size_t maximum = integer(env, a[1], 1024 * 1024);
  const ssize_t size = ::flistxattr(fd, nullptr, 0); system_check(size >= 0, "listxattr");
  if (static_cast<size_t>(size) > maximum) throw Failure{"E2BIG", "listxattr"};
  std::vector<char> data(size ? size : 1); const ssize_t read = ::flistxattr(fd, data.data(), size); system_check(read >= 0, "listxattr");
  if (read > size) throw Failure{"ERANGE", "attribute_list_changed"};
  napi_value result; check(napi_create_array(env, &result)); uint32_t index = 0;
  for (size_t offset = 0; offset < static_cast<size_t>(read);) {
    const size_t length = strnlen(data.data() + offset, read - offset);
    if (!length || offset + length >= static_cast<size_t>(read)) throw Failure{"EINVAL", "attribute_name"};
    const std::string name(data.data() + offset, length); auto value = text(env, name);
    if (string(env, value) != name) throw Failure{"ENOTSUP", "attribute_name_encoding"};
    check(napi_set_element(env, result, index++, value)); offset += length + 1;
  }
  return result;
)
CALLBACK(getXattr, 3,
  const int fd = a.fd(0); const auto name = string(env, a[1], 255); const size_t maximum = integer(env, a[2], 1024 * 1024);
  const ssize_t size = ::fgetxattr(fd, name.c_str(), nullptr, 0); system_check(size >= 0, "getxattr"); if (static_cast<size_t>(size) > maximum) throw Failure{"E2BIG", "getxattr"};
  std::vector<char> data(size ? size : 1); const ssize_t read = ::fgetxattr(fd, name.c_str(), data.data(), size); system_check(read >= 0, "getxattr"); if (read > size) throw Failure{"ERANGE", "attribute_changed"}; return bytes(env, data.data(), read);
)
CALLBACK(setXattr, 3,
  const auto name = string(env, a[1], 255); void* data; size_t length; check(napi_get_buffer_info(env, a[2], &data, &length));
  if (length > 1024 * 1024) throw Failure{"E2BIG", "setxattr"}; system_check(::fsetxattr(a.fd(0), name.c_str(), data, length, 0) == 0, "setxattr"); return nothing(env);
)
CALLBACK(removeXattr, 2, const auto name = string(env, a[1], 255); system_check(::fremovexattr(a.fd(0), name.c_str()) == 0, "removexattr"); return nothing(env);)
CALLBACK(chownFd, 3, system_check(::fchown(a.fd(0), integer(env, a[1], UINT32_MAX), integer(env, a[2], UINT32_MAX)) == 0, "chown"); return nothing(env);)
CALLBACK(chmodFd, 2, system_check(::fchmod(a.fd(0), integer(env, a[1], 0777)) == 0, "chmod"); return nothing(env);)
CALLBACK(syncFd, 1, system_check(::fsync(a.fd(0)) == 0, "fsync"); return nothing(env);)
CALLBACK(accessFd, 1, system_check(::syscall(SYS_faccessat2, a.fd(0), "", W_OK, AT_EMPTY_PATH | AT_EACCESS) == 0, "access"); return nothing(env);)
CALLBACK(readFd, 3,
  const auto offset = integer(env, a[1], 8 * 1024 * 1024), maximum = integer(env, a[2], 262144);
  std::vector<char> data(maximum ? maximum : 1); const auto count = ::pread(a.fd(0), data.data(), maximum, offset); system_check(count >= 0, "pread"); return bytes(env, data.data(), count);
)
CALLBACK(writeFd, 3,
  const auto offset = integer(env, a[1], 8 * 1024 * 1024); void* data; size_t size; check(napi_get_buffer_info(env, a[2], &data, &size));
  if (size > 262144 || offset + size > 8 * 1024 * 1024) throw Failure{"E2BIG", "pwrite"}; const auto count = ::pwrite(a.fd(0), data, size, offset); system_check(count >= 0, "pwrite"); return number(env, count);
)
CALLBACK(mkdirAt, 2, const auto name = component(env, a[1]); system_check(::mkdirat(a.fd(0), name.c_str(), 0700) == 0, "mkdirat"); return nothing(env);)
CALLBACK(unlinkAt, 4,
  const auto name = component(env, a[1]), expected = string(env, a[2]); bool directory; check(napi_get_value_bool(env, a[3], &directory)); const auto seen = observe(a.fd(0), name.c_str());
  if (seen.id != expected || directory != static_cast<bool>(S_ISDIR(seen.data.stx_mode)) || !directory && (!S_ISREG(seen.data.stx_mode) || seen.data.stx_nlink != 1)) throw Failure{"EACCES", "unlink_identity_changed"};
  system_check(::unlinkat(a.fd(0), name.c_str(), directory ? AT_REMOVEDIR : 0) == 0, "unlinkat"); return nothing(env);
)
CALLBACK(renameAt, 6,
  const auto from = component(env, a[1]), to = component(env, a[3]), source = string(env, a[4]);
  const auto seen = observe(a.fd(0), from.c_str()); if (seen.witness != source || !S_ISREG(seen.data.stx_mode) || seen.data.stx_nlink != 1) throw Failure{"EACCES", "rename_source_changed"};
  napi_valuetype type; check(napi_typeof(env, a[5], &type)); const bool absent = type == napi_null;
  if (!absent) { const auto target = observe(a.fd(2), to.c_str()); if (target.witness != string(env, a[5]) || !S_ISREG(target.data.stx_mode) || target.data.stx_nlink != 1) throw Failure{"EACCES", "rename_target_changed"}; }
  const int result = absent ? ::syscall(SYS_renameat2, a.fd(0), from.c_str(), a.fd(2), to.c_str(), RENAME_NOREPLACE) : ::renameat(a.fd(0), from.c_str(), a.fd(2), to.c_str());
  system_check(result == 0, "renameat"); return nothing(env);
)
CALLBACK(readDirectory, 2,
  const size_t maximum = integer(env, a[1], 4096); const int copy = ::fcntl(a.fd(0), F_DUPFD_CLOEXEC, 0); system_check(copy >= 0, "dup_directory");
  DIR* directory = ::fdopendir(copy); if (!directory) { const int saved = errno; ::close(copy); errno = saved; throw Failure{error_code(errno), "fdopendir"}; }
  napi_value result; size_t count = 0;
  try { check(napi_create_array(env, &result)); errno = 0; while (auto entry = ::readdir(directory)) {
    const std::string name(entry->d_name); if (name == "." || name == "..") continue;
    if (++count > maximum) throw Failure{"E2BIG", "directory_size"}; auto value = text(env, name); if (string(env, value) != name) throw Failure{"ENOTSUP", "directory_encoding"}; check(napi_set_element(env, result, count - 1, value)); errno = 0;
  } system_check(errno == 0, "readdir"); } catch (...) { ::closedir(directory); throw; }
  system_check(::closedir(directory) == 0, "closedir"); return result;
)
#undef CALLBACK
}
napi_value InitLinux(napi_env env) {
  return call(env, [&]() { auto result = object(env);
#define EXPORT(name, function) expose(env, result, name, function)
    EXPORT("openAt", openAt); EXPORT("close", closeFd); EXPORT("stat", statFd); EXPORT("statAt", statAt); EXPORT("fileFlags", fileFlags);
    EXPORT("listXattrs", listXattrs); EXPORT("getXattr", getXattr); EXPORT("setXattr", setXattr); EXPORT("removeXattr", removeXattr);
    EXPORT("chown", chownFd); EXPORT("chmod", chmodFd); EXPORT("fsync", syncFd); EXPORT("access", accessFd); EXPORT("read", readFd); EXPORT("write", writeFd);
    EXPORT("mkdirAt", mkdirAt); EXPORT("unlinkAt", unlinkAt); EXPORT("renameAt", renameAt); EXPORT("readDirectory", readDirectory);
#undef EXPORT
    return result;
  });
}
