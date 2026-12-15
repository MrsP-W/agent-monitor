// Node 未提供逐级打开目录和读取卷标识的接口。异步查询使用 libuv 工作线程。
#include <node_api.h>
#include <cerrno>
#include <cstring>
#include <dirent.h>
#include <fcntl.h>
#include <string>
#include <sys/stat.h>
#include <unistd.h>
#include <utility>
#include <vector>
#ifdef __APPLE__
#include <sys/attr.h>
#include <uuid/uuid.h>
#endif

namespace {
enum class Operation { openFile, listDirectory, volumeUuid };
struct Lookup {
  napi_async_work work = nullptr;
  napi_deferred result = nullptr;
  int root = -1, file = -1, error = 0;
  Operation operation;
  std::string path;
  std::vector<std::string> names;
  uint64_t dev = 0;
  std::string uuid;
};

void readVolumeUuid(Lookup& job) {
#ifdef __APPLE__
  // 在一次调用中取得卷标识和设备号，避免把路径改挂后的卷标识配给先前的 stat 结果。
  struct attrlist attrs{};
  attrs.bitmapcount = ATTR_BIT_MAP_COUNT;
  attrs.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_DEVID;
  attrs.volattr = ATTR_VOL_INFO | ATTR_VOL_UUID;
  struct {
    uint32_t length;
    attribute_set_t returned;
    dev_t dev;
    uuid_t uuid;
  } info{};
  int status = job.root >= 0 ? fgetattrlist(job.root, &attrs, &info, sizeof(info), 0)
                             : getattrlist(job.path.c_str(), &attrs, &info, sizeof(info), FSOPT_NOFOLLOW);
  if (status == 0 && info.length == sizeof(info) && (info.returned.commonattr & ATTR_CMN_DEVID) &&
      (info.returned.volattr & ATTR_VOL_UUID) && static_cast<uint64_t>(info.dev) == job.dev && !uuid_is_null(info.uuid)) {
    uuid_string_t uuid;
    uuid_unparse_lower(info.uuid, uuid);
    job.uuid = uuid;
  }
#endif
}

napi_value volumeResult(napi_env env, const Lookup& job) {
  napi_value result;
  if (job.uuid.empty()) napi_get_undefined(env, &result);
  else napi_create_string_utf8(env, job.uuid.data(), job.uuid.size(), &result);
  return result;
}

void lookup(napi_env, void* data) {
  auto& job = *static_cast<Lookup*>(data);
  if (job.operation == Operation::volumeUuid) { readVolumeUuid(job); return; }
  const bool list = job.operation == Operation::listDirectory;
  constexpr int flags = O_RDONLY | O_NONBLOCK | O_CLOEXEC | O_NOFOLLOW;
  // Start a private directory stream, independent of the caller's directory offset.
  int fd = openat(job.root, ".", flags | O_DIRECTORY);
  if (fd < 0) { job.error = errno; return; }
  size_t start = 0;
  while (start < job.path.size()) {
    const size_t end = job.path.find('/', start);
    const bool last = end == std::string::npos;
    const auto name = job.path.substr(start, end - start);
    if (name.empty() || name == "." || name == ".." || name.find('\0') != std::string::npos) {
      job.error = EINVAL;
      break;
    }
    int child = openat(fd, name.c_str(), flags | (last && !list ? 0 : O_DIRECTORY));
    if (child < 0) { job.error = errno; break; }
    close(fd);
    fd = child;
    if (last) break;
    start = end + 1;
  }
  if (job.error) { close(fd); return; }
  if (!list) {
    struct stat info;
    if (fstat(fd, &info) < 0) job.error = errno;
    else if (!S_ISREG(info.st_mode)) job.error = EINVAL;
    if (job.error) close(fd);
    else job.file = fd;
    return;
  }

  DIR* entries = fdopendir(fd);
  if (!entries) { job.error = errno; close(fd); return; }
  errno = 0;
  while (auto entry = readdir(entries)) {
    if (strcmp(entry->d_name, ".") && strcmp(entry->d_name, "..")) job.names.emplace_back(entry->d_name);
    errno = 0;
  }
  job.error = errno;
  closedir(entries);
}

void complete(napi_env env, napi_status status, void* data) {
  auto* job = static_cast<Lookup*>(data);
  napi_value result;
  if (status != napi_ok || job->error) {
    if (job->file >= 0) close(job->file);
    int error = job->error ? job->error : ECANCELED;
    napi_value message, code;
    napi_create_string_utf8(env, strerror(error), NAPI_AUTO_LENGTH, &message);
    const char* kind = error == ENOENT ? "ENOENT" : error == ENOTDIR ? "ENOTDIR" : "ERR_CODEX_LOG_OPEN";
    napi_create_string_utf8(env, kind, NAPI_AUTO_LENGTH, &code);
    napi_create_error(env, code, message, &result);
    napi_reject_deferred(env, job->result, result);
  } else {
    if (job->operation == Operation::volumeUuid) {
      result = volumeResult(env, *job);
    } else if (job->operation == Operation::listDirectory) {
      napi_create_array_with_length(env, job->names.size(), &result);
      uint32_t index = 0;
      for (const auto& name : job->names) {
        napi_value value;
        napi_create_string_utf8(env, name.data(), name.size(), &value);
        napi_set_element(env, result, index++, value);
      }
    } else {
      napi_create_int32(env, job->file, &result); // The JS reader now owns this descriptor.
    }
    napi_resolve_deferred(env, job->result, result);
  }
  napi_delete_async_work(env, job->work);
  delete job;
}

napi_value schedule(napi_env env, Lookup* job) {
  napi_value promise, label;
  napi_create_string_utf8(env, "Codex directory lookup", NAPI_AUTO_LENGTH, &label);
  napi_create_promise(env, &job->result, &promise);
  if (napi_create_async_work(env, nullptr, label, lookup, complete, job, &job->work) != napi_ok ||
      napi_queue_async_work(env, job->work) != napi_ok) {
    if (job->work) napi_delete_async_work(env, job->work);
    delete job;
    napi_throw_error(env, nullptr, "Cannot schedule Codex directory lookup");
    return nullptr;
  }
  return promise;
}

bool readPath(napi_env env, napi_value value, std::string& path) {
  size_t length;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok) return false;
  path.resize(length + 1);
  if (napi_get_value_string_utf8(env, value, path.data(), path.size(), &length) != napi_ok) return false;
  path.resize(length);
  return true;
}

napi_value start(napi_env env, napi_callback_info call) {
  size_t argc = 3;
  napi_value args[3];
  napi_get_cb_info(env, call, &argc, args, nullptr, nullptr);
  Lookup job{};
  bool list;
  if (argc != 3 || napi_get_value_int32(env, args[0], &job.root) != napi_ok || job.root < 0 ||
      !readPath(env, args[1], job.path) || napi_get_value_bool(env, args[2], &list) != napi_ok) {
    napi_throw_type_error(env, nullptr, "Invalid Codex directory lookup");
    return nullptr;
  }
  job.operation = list ? Operation::listDirectory : Operation::openFile;
  return schedule(env, new Lookup(std::move(job)));
}

bool readDevice(napi_env env, napi_value value, uint64_t& dev) {
  bool lossless;
  if (napi_get_value_bigint_uint64(env, value, &dev, &lossless) != napi_ok) return false;
  if (lossless) return true;
  int64_t signedDev;
  if (napi_get_value_bigint_int64(env, value, &signedDev, &lossless) != napi_ok || !lossless) return false;
  dev = static_cast<uint64_t>(signedDev);
  return true;
}

template<bool async>
napi_value volumeUuid(napi_env env, napi_callback_info call) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, call, &argc, args, nullptr, nullptr);
  Lookup job{};
  job.operation = Operation::volumeUuid;
  if (argc != 2 || !readDevice(env, args[1], job.dev) ||
      (!readPath(env, args[0], job.path) && (napi_get_value_int32(env, args[0], &job.root) != napi_ok || job.root < 0))) {
    napi_throw_type_error(env, nullptr, "读取卷标识需要目录路径或句柄，以及设备号");
    return nullptr;
  }
  if (async) return schedule(env, new Lookup(std::move(job)));
  readVolumeUuid(job);
  return volumeResult(env, job);
}
} // namespace

NAPI_MODULE_INIT() {
  const napi_property_descriptor methods[] = {
    {"lookup", nullptr, start, nullptr, nullptr, nullptr, napi_default_jsproperty, nullptr},
    {"volumeUuid", nullptr, volumeUuid<true>, nullptr, nullptr, nullptr, napi_default_jsproperty, nullptr},
    {"volumeUuidSync", nullptr, volumeUuid<false>, nullptr, nullptr, nullptr, napi_default_jsproperty, nullptr},
  };
  napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
  return exports;
}
