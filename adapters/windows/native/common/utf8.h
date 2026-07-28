#pragma once

#include <windows.h>

#include <string>

namespace calibr::windows {

inline std::string Utf8(const std::wstring& text) {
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

}  // namespace calibr::windows
