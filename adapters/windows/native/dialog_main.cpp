// One-shot Windows Common Item Dialog adapter for calibr.
#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0600
#include <windows.h>
#include <shobjidl_core.h>

#include <iostream>
#include <string>
#include <vector>

#include "common/utf8.h"

namespace {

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
                                    CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&dialog));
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
        for (std::size_t i = 0; i < pieces.size(); i += 2) {
          if (!pieces[i].empty() && !pieces[i + 1].empty()) specs.push_back({pieces[i].c_str(), pieces[i + 1].c_str()});
        }
        if (!specs.empty()) status = dialog->SetFileTypes(static_cast<UINT>(specs.size()), specs.data());
      }
    }
    if (SUCCEEDED(status) && !initial_dir.empty()) {
      IShellItem* initial = nullptr;
      if (SUCCEEDED(SHCreateItemFromParsingName(initial_dir.c_str(), nullptr, IID_PPV_ARGS(&initial)))) {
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
          const std::string output = calibr::windows::Utf8(path);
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
  if (FAILED(status)) { std::cerr << "picker failed\n"; return 2; }
  return 0;
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
  if (argc < 2 || (std::wstring(argv[1]) != L"--pick-file" && std::wstring(argv[1]) != L"--pick-folder")) {
    std::cerr << "invalid picker arguments\n";
    return 2;
  }
  const bool folder = std::wstring(argv[1]) == L"--pick-folder";
  std::wstring title, initial_dir, filter;
  for (int index = 2; index < argc; ++index) {
    const std::wstring option = argv[index];
    if ((option == L"--title" || option == L"--initial-dir" || option == L"--filter") && index + 1 < argc) {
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
