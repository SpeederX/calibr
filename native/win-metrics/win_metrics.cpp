// Native Windows telemetry helper for calibr.
//
// Protocol: one JSON object containing a numeric `pid` and an explicit `kind`
// (`process` or `system`) per stdin line; one JSON response per stdout line.
// Diagnostics only go to stderr. This deliberately uses PDH English counter
// APIs, never localized display names.
//
// Example:
//   echo {"pid":1234,"kind":"process"} | calibr-win-metrics.exe

#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0600
#include <windows.h>
#include <pdh.h>
#include <pdhmsg.h>
#include <psapi.h>
#include <shobjidl_core.h>

#include <algorithm>
#include <array>
#include <cctype>
#include <cmath>
#include <cstdint>
#include <cwchar>
#include <iomanip>
#include <iostream>
#include <locale>
#include <limits>
#include <memory>
#include <sstream>
#include <string>
#include <utility>
#include <vector>

#pragma comment(lib, "pdh.lib")
#pragma comment(lib, "psapi.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "shell32.lib")

namespace {

constexpr double kUnavailable = -1.0;
constexpr std::size_t kMaxRequestBytes = 4096;

enum class RequestKind { kProcess, kSystem, kAll };

struct Metrics {
  std::uint32_t pid = 0;
  double process_working_set_mib = kUnavailable;
  double process_private_bytes_mib = kUnavailable;
  // Resolved through the localized Process performance-counter instance that
  // matches the requested PID; do not substitute commit/private bytes.
  double process_virtual_bytes_mib = kUnavailable;
  double process_disk_read_bytes = kUnavailable;
  double process_page_faults = kUnavailable;
  double shared_mib = kUnavailable;
  double disk_read_mb_s = kUnavailable;
  double system_page_reads_per_sec = kUnavailable;
  double system_pages_input_per_sec = kUnavailable;
  double pagefile_usage_pct = kUnavailable;
};

struct Request {
  std::uint32_t pid = 0;
  RequestKind kind = RequestKind::kAll;
};

bool IsValueStatus(PDH_STATUS status) {
  return status == ERROR_SUCCESS || status == PDH_CSTATUS_NEW_DATA ||
         status == PDH_CSTATUS_VALID_DATA;
}

std::string Trim(std::string text) {
  const auto first = std::find_if_not(text.begin(), text.end(), [](unsigned char c) {
    return std::isspace(c) != 0;
  });
  const auto last = std::find_if_not(text.rbegin(), text.rend(), [](unsigned char c) {
    return std::isspace(c) != 0;
  }).base();
  return first >= last ? "" : std::string(first, last);
}

std::string Utf8(const std::wstring& text) {
  if (text.empty()) return "";
  const int bytes = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS,
                                        text.data(), static_cast<int>(text.size()),
                                        nullptr, 0, nullptr, nullptr);
  if (bytes <= 0) return "";
  std::string output(static_cast<std::size_t>(bytes), '\0');
  if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text.data(),
                          static_cast<int>(text.size()), output.data(), bytes,
                          nullptr, nullptr) != bytes) return "";
  return output;
}

std::vector<std::wstring> SplitFilter(const std::wstring& filter) {
  std::vector<std::wstring> pieces;
  std::size_t start = 0;
  for (;;) {
    const std::size_t divider = filter.find(L'|', start);
    pieces.push_back(filter.substr(start, divider == std::wstring::npos
                                           ? std::wstring::npos : divider - start));
    if (divider == std::wstring::npos) break;
    start = divider + 1;
  }
  return pieces;
}

int PickPath(bool folder, const std::wstring& title,
             const std::wstring& initial_dir, const std::wstring& filter) {
  const HRESULT initialized = CoInitializeEx(
      nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
  if (FAILED(initialized)) {
    std::cerr << "picker COM initialization failed\n";
    return 2;
  }

  IFileOpenDialog* dialog = nullptr;
  HRESULT status = CoCreateInstance(CLSID_FileOpenDialog, nullptr,
                                    CLSCTX_INPROC_SERVER,
                                    IID_PPV_ARGS(&dialog));
  if (SUCCEEDED(status)) {
    FILEOPENDIALOGOPTIONS options = 0;
    status = dialog->GetOptions(&options);
    if (SUCCEEDED(status)) {
      options |= FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST;
      options |= folder ? FOS_PICKFOLDERS : FOS_FILEMUSTEXIST;
      status = dialog->SetOptions(options);
    }
    if (SUCCEEDED(status) && !title.empty()) status = dialog->SetTitle(title.c_str());
    if (SUCCEEDED(status) && !folder && !filter.empty()) {
      const auto pieces = SplitFilter(filter);
      if (pieces.size() >= 2 && pieces.size() % 2 == 0) {
        std::vector<COMDLG_FILTERSPEC> specs;
        specs.reserve(pieces.size() / 2);
        for (std::size_t i = 0; i < pieces.size(); i += 2) {
          if (!pieces[i].empty() && !pieces[i + 1].empty())
            specs.push_back({pieces[i].c_str(), pieces[i + 1].c_str()});
        }
        if (!specs.empty()) status = dialog->SetFileTypes(
            static_cast<UINT>(specs.size()), specs.data());
      }
    }
    if (SUCCEEDED(status) && !initial_dir.empty()) {
      IShellItem* initial = nullptr;
      if (SUCCEEDED(SHCreateItemFromParsingName(initial_dir.c_str(), nullptr,
                                                IID_PPV_ARGS(&initial)))) {
        // An unavailable/stale initial directory must not make the picker
        // unusable; the shell can still open its default location.
        dialog->SetFolder(initial);
        initial->Release();
      }
    }
    if (SUCCEEDED(status)) status = dialog->Show(nullptr);
    if (status == HRESULT_FROM_WIN32(ERROR_CANCELLED)) status = S_FALSE;
    if (SUCCEEDED(status) && status != S_FALSE) {
      IShellItem* selected = nullptr;
      status = dialog->GetResult(&selected);
      if (SUCCEEDED(status)) {
        PWSTR path = nullptr;
        status = selected->GetDisplayName(SIGDN_FILESYSPATH, &path);
        if (SUCCEEDED(status) && path != nullptr) {
          const std::string output = Utf8(path);
          CoTaskMemFree(path);
          if (!output.empty()) std::cout << output << "\n" << std::flush;
          else status = E_FAIL;
        } else if (SUCCEEDED(status)) status = E_FAIL;
        selected->Release();
      }
    }
  }
  if (dialog != nullptr) dialog->Release();
  CoUninitialize();
  if (status == S_FALSE || status == HRESULT_FROM_WIN32(ERROR_CANCELLED)) return 0;
  if (FAILED(status)) {
    std::cerr << "picker failed\n";
    return 2;
  }
  return 0;
}

bool ParseRequest(const std::string& request, Request* parsed) {
  const auto key = request.find("\"pid\"");
  if (key == std::string::npos) return false;
  const auto colon = request.find(':', key + 5);
  if (colon == std::string::npos) return false;
  std::size_t at = colon + 1;
  while (at < request.size() && std::isspace(static_cast<unsigned char>(request[at]))) ++at;
  std::size_t end = at;
  while (end < request.size() && std::isdigit(static_cast<unsigned char>(request[end]))) ++end;
  if (end == at) return false;
  try {
    const auto parsed_pid = std::stoull(request.substr(at, end - at));
    if (parsed_pid == 0 || parsed_pid > MAXDWORD) return false;
    parsed->pid = static_cast<std::uint32_t>(parsed_pid);
  } catch (...) {
    return false;
  }

  const auto kind_key = request.find("\"kind\"");
  if (kind_key == std::string::npos) return false;
  const auto colon_kind = request.find(':', kind_key + 6);
  if (colon_kind == std::string::npos) return false;
  const auto quote_start = request.find('"', colon_kind + 1);
  if (quote_start == std::string::npos) return false;
  const auto quote_end = request.find('"', quote_start + 1);
  if (quote_end == std::string::npos) return false;
  const std::string kind = request.substr(quote_start + 1, quote_end - quote_start - 1);
  if (kind == "process") parsed->kind = RequestKind::kProcess;
  else if (kind == "system") parsed->kind = RequestKind::kSystem;
  else if (kind == "all") parsed->kind = RequestKind::kAll;
  else return false;
  return true;
}

const char* KindName(RequestKind kind) {
  switch (kind) {
    case RequestKind::kProcess: return "process";
    case RequestKind::kSystem: return "system";
    case RequestKind::kAll: return "all";
  }
  return "all";
}

void SampleProcess(std::uint32_t pid, Metrics* metrics) {
  HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ,
                               FALSE, pid);
  if (process == nullptr) return;

  PROCESS_MEMORY_COUNTERS_EX memory{};
  memory.cb = sizeof(memory);
  if (GetProcessMemoryInfo(process,
                           reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&memory),
                           sizeof(memory))) {
    metrics->process_working_set_mib =
        static_cast<double>(memory.WorkingSetSize) / 1024.0 / 1024.0;
    // PrivateUsage is Windows' process private commit (Private Bytes), matching
    // the intended meaning of the existing PrivateMemorySize64 field.
    metrics->process_private_bytes_mib =
        static_cast<double>(memory.PrivateUsage) / 1024.0 / 1024.0;
    metrics->process_page_faults = static_cast<double>(memory.PageFaultCount);
  }

  IO_COUNTERS io{};
  if (GetProcessIoCounters(process, &io)) {
    metrics->process_disk_read_bytes = static_cast<double>(io.ReadTransferCount);
  }
  CloseHandle(process);
}

std::wstring LocalizeEnglishCounterPath(const wchar_t* english_path) {
  PDH_HQUERY query = nullptr;
  PDH_HCOUNTER counter = nullptr;
  if (PdhOpenQueryW(nullptr, 0, &query) != ERROR_SUCCESS) return L"";
  const PDH_STATUS add_status =
      PdhAddEnglishCounterW(query, english_path, 0, &counter);
  if (add_status != ERROR_SUCCESS) {
    PdhCloseQuery(query);
    return L"";
  }

  DWORD bytes = 0;
  PDH_STATUS info_status = PdhGetCounterInfoW(counter, FALSE, &bytes, nullptr);
  if (info_status != PDH_MORE_DATA || bytes == 0) {
    PdhCloseQuery(query);
    return L"";
  }
  std::vector<BYTE> buffer(bytes);
  auto* info = reinterpret_cast<PDH_COUNTER_INFO_W*>(buffer.data());
  info_status = PdhGetCounterInfoW(counter, FALSE, &bytes, info);
  std::wstring localized =
      info_status == ERROR_SUCCESS && info->szFullPath != nullptr
          ? std::wstring(info->szFullPath)
          : L"";
  PdhCloseQuery(query);
  return localized;
}

std::vector<std::wstring> ExpandLocalizedWildcard(const std::wstring& localized_path) {
  if (localized_path.empty()) return {};
  DWORD characters = 0;
  PDH_STATUS status = PdhExpandWildCardPathW(
      nullptr, localized_path.c_str(), nullptr, &characters, 0);
  if (status != PDH_MORE_DATA || characters == 0) return {};
  std::vector<wchar_t> paths(characters);
  status = PdhExpandWildCardPathW(
      nullptr, localized_path.c_str(), paths.data(), &characters, 0);
  if (status != ERROR_SUCCESS) return {};

  std::vector<std::wstring> result;
  for (const wchar_t* current = paths.data(); *current != L'\0';
       current += wcslen(current) + 1) {
    result.emplace_back(current);
  }
  return result;
}

std::vector<std::wstring> LocalizedExpandedEnglishPaths(const wchar_t* english_path) {
  return ExpandLocalizedWildcard(LocalizeEnglishCounterPath(english_path));
}

std::wstring CounterInstanceKey(const std::wstring& full_path) {
  const auto separator = full_path.find_last_of(L'\\');
  return separator == std::wstring::npos ? L"" : full_path.substr(0, separator);
}

class PdhSampler {
 public:
  PdhSampler() { Initialise(); }
  ~PdhSampler() {
    if (query_ != nullptr) PdhCloseQuery(query_);
  }

  void Sample(Metrics* metrics) {
    if (query_ == nullptr) return;
    if (PdhCollectQueryData(query_) != ERROR_SUCCESS) return;
    const double disk = Value(disk_read_);
    metrics->shared_mib = SampleSharedMib();
    metrics->disk_read_mb_s = disk < 0.0 ? kUnavailable : disk / 1024.0 / 1024.0;
    metrics->system_page_reads_per_sec = Value(page_reads_);
    metrics->system_pages_input_per_sec = Value(pages_input_);
    metrics->pagefile_usage_pct = Value(pagefile_usage_);
  }

 private:
  PDH_HQUERY query_ = nullptr;
  std::wstring shared_localized_wildcard_;
  PDH_HCOUNTER disk_read_ = nullptr;
  PDH_HCOUNTER page_reads_ = nullptr;
  PDH_HCOUNTER pages_input_ = nullptr;
  PDH_HCOUNTER pagefile_usage_ = nullptr;

  void Initialise() {
    if (PdhOpenQueryW(nullptr, 0, &query_) != ERROR_SUCCESS) {
      query_ = nullptr;
      return;
    }
    shared_localized_wildcard_ =
        LocalizeEnglishCounterPath(L"\\GPU Adapter Memory(*)\\Shared Usage");
    AddEnglish(L"\\PhysicalDisk(_Total)\\Disk Read Bytes/sec", &disk_read_);
    AddEnglish(L"\\Memory\\Page Reads/sec", &page_reads_);
    AddEnglish(L"\\Memory\\Pages Input/sec", &pages_input_);
    AddEnglish(L"\\Paging File(_Total)\\% Usage", &pagefile_usage_);
  }

  void AddEnglish(const wchar_t* path, PDH_HCOUNTER* counter) {
    if (query_ == nullptr) return;
    if (PdhAddEnglishCounterW(query_, path, 0, counter) != ERROR_SUCCESS) {
      *counter = nullptr;
    }
  }

  double SampleSharedMib() const {
    if (shared_localized_wildcard_.empty()) return kUnavailable;
    // WDDM instances can appear after llama-server starts. Re-expand into a
    // short-lived query each system request instead of retaining an unbounded
    // collection of handles for instances that have since disappeared. The
    // disk/page/pagefile rate query remains persistent above.
    PDH_HQUERY shared_query = nullptr;
    if (PdhOpenQueryW(nullptr, 0, &shared_query) != ERROR_SUCCESS) {
      return kUnavailable;
    }
    std::vector<PDH_HCOUNTER> counters;
    for (const auto& localized_path :
         ExpandLocalizedWildcard(shared_localized_wildcard_)) {
      PDH_HCOUNTER counter = nullptr;
      if (PdhAddCounterW(shared_query, localized_path.c_str(), 0, &counter) ==
          ERROR_SUCCESS) {
        counters.push_back(counter);
      }
    }
    const PDH_STATUS collect_status = PdhCollectQueryData(shared_query);
    const double bytes = collect_status == ERROR_SUCCESS ? SumCounters(counters)
                                                        : kUnavailable;
    PdhCloseQuery(shared_query);
    return bytes < 0.0 ? kUnavailable : bytes / 1024.0 / 1024.0;
  }

  static double Value(PDH_HCOUNTER counter) {
    if (counter == nullptr) return kUnavailable;
    PDH_FMT_COUNTERVALUE value{};
    const PDH_STATUS status = PdhGetFormattedCounterValue(
        counter, PDH_FMT_DOUBLE | PDH_FMT_NOSCALE, nullptr, &value);
    if (!IsValueStatus(status) || !IsValueStatus(value.CStatus) ||
        !std::isfinite(value.doubleValue)) {
      return kUnavailable;
    }
    return value.doubleValue;
  }

  static double SumCounters(const std::vector<PDH_HCOUNTER>& counters) {
    if (counters.empty()) return kUnavailable;
    double sum = 0.0;
    bool observed = false;
    for (const auto counter : counters) {
      const double value = Value(counter);
      if (value < 0.0) continue;
      sum += value;
      observed = true;
    }
    return observed ? sum : kUnavailable;
  }
};

class ProcessVirtualBytesSampler {
 public:
  ~ProcessVirtualBytesSampler() { Close(); }

  double Sample(std::uint32_t pid) {
    if (pid_ != pid && !Rebuild(pid)) return kUnavailable;
    const double first = CollectAndFind(pid);
    if (first >= 0.0) return first;
    // A process can take time to appear in the Process performance object.
    // Refresh a same-PID miss rather than preserving it as -1 forever.
    if (!Rebuild(pid)) return kUnavailable;
    return CollectAndFind(pid);
  }

 private:
  double CollectAndFind(std::uint32_t pid) {
    if (query_ == nullptr || PdhCollectQueryData(query_) != ERROR_SUCCESS) {
      return kUnavailable;
    }
    for (const auto& pair : counters_) {
      const double observed_pid = Value(pair.id_process);
      if (observed_pid < 0.0 ||
          static_cast<std::uint32_t>(std::llround(observed_pid)) != pid) {
        continue;
      }
      const double virtual_bytes = Value(pair.virtual_bytes);
      return virtual_bytes < 0.0 ? kUnavailable : virtual_bytes / 1024.0 / 1024.0;
    }
    return kUnavailable;
  }

  struct CounterPair {
    PDH_HCOUNTER id_process = nullptr;
    PDH_HCOUNTER virtual_bytes = nullptr;
  };

  std::uint32_t pid_ = 0;
  PDH_HQUERY query_ = nullptr;
  std::vector<CounterPair> counters_;

  void Close() {
    counters_.clear();
    pid_ = 0;
    if (query_ != nullptr) PdhCloseQuery(query_);
    query_ = nullptr;
  }

  bool Rebuild(std::uint32_t pid) {
    Close();
    const auto id_paths =
        LocalizedExpandedEnglishPaths(L"\\Process(*)\\ID Process");
    const auto virtual_paths =
        LocalizedExpandedEnglishPaths(L"\\Process(*)\\Virtual Bytes");
    if (id_paths.empty() || virtual_paths.empty() ||
        PdhOpenQueryW(nullptr, 0, &query_) != ERROR_SUCCESS) {
      Close();
      return false;
    }

    for (const auto& id_path : id_paths) {
      const std::wstring id_key = CounterInstanceKey(id_path);
      const auto virtual_it = std::find_if(
          virtual_paths.begin(), virtual_paths.end(),
          [&id_key](const std::wstring& candidate) {
            return CounterInstanceKey(candidate) == id_key;
          });
      if (virtual_it == virtual_paths.end()) continue;

      CounterPair pair;
      if (PdhAddCounterW(query_, id_path.c_str(), 0, &pair.id_process) != ERROR_SUCCESS ||
          PdhAddCounterW(query_, virtual_it->c_str(), 0, &pair.virtual_bytes) != ERROR_SUCCESS) {
        continue;
      }
      counters_.push_back(pair);
    }
    if (counters_.empty()) {
      Close();
      return false;
    }
    pid_ = pid;
    return true;
  }

  static double Value(PDH_HCOUNTER counter) {
    if (counter == nullptr) return kUnavailable;
    PDH_FMT_COUNTERVALUE value{};
    const PDH_STATUS status = PdhGetFormattedCounterValue(
        counter, PDH_FMT_DOUBLE | PDH_FMT_NOSCALE, nullptr, &value);
    if (!IsValueStatus(status) || !IsValueStatus(value.CStatus) ||
        !std::isfinite(value.doubleValue)) {
      return kUnavailable;
    }
    return value.doubleValue;
  }
};

void SampleRequest(const Request& request, PdhSampler* sampler,
                   ProcessVirtualBytesSampler* virtual_bytes_sampler,
                   Metrics* metrics) {
  metrics->pid = request.pid;
  if (request.kind == RequestKind::kProcess ||
      request.kind == RequestKind::kAll) {
    SampleProcess(metrics->pid, metrics);
    metrics->process_virtual_bytes_mib =
        virtual_bytes_sampler->Sample(metrics->pid);
  }
  if (request.kind == RequestKind::kSystem ||
      request.kind == RequestKind::kAll) {
    sampler->Sample(metrics);
  }
}

void WriteNumber(std::ostream& stream, double value) {
  if (value < 0.0 || !std::isfinite(value)) {
    stream << "-1";
  } else {
    stream << std::fixed << std::setprecision(3) << value;
  }
}

void WriteResponse(const Metrics& metrics, RequestKind kind) {
  std::ostringstream out;
  out.imbue(std::locale::classic());
  out << "{\"ok\":true,\"pid\":" << metrics.pid
      << ",\"kind\":\"" << KindName(kind) << "\"";
  const auto field = [&out](const char* name, double value) {
    out << ",\"" << name << "\":";
    WriteNumber(out, value);
  };
  field("process_working_set_mib", metrics.process_working_set_mib);
  field("process_private_bytes_mib", metrics.process_private_bytes_mib);
  field("process_virtual_bytes_mib", metrics.process_virtual_bytes_mib);
  field("process_disk_read_bytes", metrics.process_disk_read_bytes);
  field("process_page_faults", metrics.process_page_faults);
  field("shared_mib", metrics.shared_mib);
  field("disk_read_mb_s", metrics.disk_read_mb_s);
  field("system_page_reads_per_sec", metrics.system_page_reads_per_sec);
  field("system_pages_input_per_sec", metrics.system_pages_input_per_sec);
  field("pagefile_usage_pct", metrics.pagefile_usage_pct);
  out << "}";
  std::cout << out.str() << "\n" << std::flush;
}

int SelfTest() {
  PdhSampler sampler;
  ProcessVirtualBytesSampler virtual_bytes_sampler;
  const std::uint32_t pid = GetCurrentProcessId();
  Request process_request{pid, RequestKind::kProcess};
  Request system_request{pid, RequestKind::kSystem};
  Metrics first_process{};
  Metrics first_system{};
  SampleRequest(process_request, &sampler, &virtual_bytes_sampler,
                &first_process);
  SampleRequest(system_request, &sampler, &virtual_bytes_sampler,
                &first_system);
  Sleep(1100);  // PDH rate counters need a second collection interval.
  Metrics process{};
  Metrics system{};
  SampleRequest(process_request, &sampler, &virtual_bytes_sampler, &process);
  SampleRequest(system_request, &sampler, &virtual_bytes_sampler, &system);

  Metrics diagnostic = process;
  diagnostic.shared_mib = system.shared_mib;
  diagnostic.disk_read_mb_s = system.disk_read_mb_s;
  diagnostic.system_page_reads_per_sec = system.system_page_reads_per_sec;
  diagnostic.system_pages_input_per_sec = system.system_pages_input_per_sec;
  diagnostic.pagefile_usage_pct = system.pagefile_usage_pct;
  WriteResponse(diagnostic, RequestKind::kAll);

  const bool separated =
      process.shared_mib == kUnavailable &&
      process.disk_read_mb_s == kUnavailable &&
      process.system_page_reads_per_sec == kUnavailable &&
      process.system_pages_input_per_sec == kUnavailable &&
      process.pagefile_usage_pct == kUnavailable &&
      system.process_working_set_mib == kUnavailable &&
      system.process_private_bytes_mib == kUnavailable &&
      system.process_virtual_bytes_mib == kUnavailable &&
      system.process_disk_read_bytes == kUnavailable &&
      system.process_page_faults == kUnavailable;
  if (!separated || process.process_working_set_mib < 0 ||
      process.process_private_bytes_mib < 0 ||
      process.process_virtual_bytes_mib < 0 ||
      process.process_disk_read_bytes < 0 ||
      process.process_page_faults < 0) {
    std::cerr << "self-test failed: current-process Win32 metrics unavailable\n";
    return 1;
  }
  return 0;
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
  if (argc == 2 && std::wstring(argv[1]) == L"--self-test") return SelfTest();
  if (argc >= 2 && (std::wstring(argv[1]) == L"--pick-file" ||
                    std::wstring(argv[1]) == L"--pick-folder")) {
    const bool folder = std::wstring(argv[1]) == L"--pick-folder";
    std::wstring title;
    std::wstring initial_dir;
    std::wstring filter;
    for (int index = 2; index < argc; ++index) {
      const std::wstring option = argv[index];
      if ((option == L"--title" || option == L"--initial-dir" ||
           option == L"--filter") && index + 1 < argc) {
        const std::wstring value = argv[++index];
        if (option == L"--title") title = value;
        else if (option == L"--initial-dir") initial_dir = value;
        else filter = value;
        continue;
      }
      std::cerr << "invalid picker arguments\n";
      return 2;
    }
    return PickPath(folder, title, initial_dir, filter);
  }

  PdhSampler sampler;
  ProcessVirtualBytesSampler virtual_bytes_sampler;
  std::array<char, kMaxRequestBytes + 1> input{};
  for (;;) {
    std::cin.getline(input.data(), static_cast<std::streamsize>(input.size()));
    if (std::cin.eof() && std::cin.gcount() == 0) break;
    if (std::cin.fail() && !std::cin.eof()) {
      std::cin.clear();
      std::cin.ignore((std::numeric_limits<std::streamsize>::max)(), '\n');
      std::cout << "{\"ok\":false,\"error\":\"request_too_large\"}\n" << std::flush;
      continue;
    }
    Request request{};
    if (!ParseRequest(Trim(input.data()), &request) ||
        request.kind == RequestKind::kAll) {
      std::cout << "{\"ok\":false,\"error\":\"invalid_request\"}\n" << std::flush;
      if (std::cin.eof()) break;
      continue;
    }
    Metrics metrics{};
    SampleRequest(request, &sampler, &virtual_bytes_sampler, &metrics);
    WriteResponse(metrics, request.kind);
    if (std::cin.eof()) break;
  }
  return 0;
}
