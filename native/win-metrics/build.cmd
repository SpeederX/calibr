@echo off
setlocal

set "OUTPUT=%~1"
if "%OUTPUT%"=="" set "OUTPUT=%~dp0calibr-win-metrics.exe"

for %%I in ("%OUTPUT%") do set "OUTPUT_DIR=%%~dpI"
if not exist "%OUTPUT_DIR%" mkdir "%OUTPUT_DIR%"
if errorlevel 1 exit /b 1

set "OBJECT=%TEMP%\calibr-win-metrics-%RANDOM%-%RANDOM%.obj"

where cl >nul 2>nul
if errorlevel 1 (
  echo cl.exe was not found. Run this from a Visual Studio Developer Command Prompt.
  exit /b 1
)

if "%INCLUDE%"=="" (
  echo The Visual C++ environment is not initialized. Run this from a Visual Studio Developer Command Prompt.
  exit /b 1
)

cl /nologo /std:c++17 /EHsc /W4 /WX /O2 /MT /Brepro /Fo"%OBJECT%" "%~dp0win_metrics.cpp" /link /Brepro /OUT:"%OUTPUT%" pdh.lib psapi.lib ole32.lib shell32.lib uuid.lib
set "BUILD_RESULT=%ERRORLEVEL%"
if exist "%OBJECT%" del /q "%OBJECT%"
if not "%BUILD_RESULT%"=="0" exit /b %BUILD_RESULT%

dumpbin /nologo /dependents "%OUTPUT%" | findstr /i /c:"VCRUNTIME" /c:"MSVCP" /c:"ucrtbase" /c:"api-ms-win-crt" >nul
if not errorlevel 1 (
  echo Dynamic C/C++ runtime dependency detected in %OUTPUT%.
  exit /b 1
)

echo Built %OUTPUT%
"%OUTPUT%" --self-test
