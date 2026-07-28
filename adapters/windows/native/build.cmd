@echo off
setlocal

set "METRICS_OUTPUT=%~1"
if "%METRICS_OUTPUT%"=="" set "METRICS_OUTPUT=%~dp0calibr-metrics-adapter.exe"
set "DIALOG_OUTPUT=%~2"
if "%DIALOG_OUTPUT%"=="" set "DIALOG_OUTPUT=%~dp0calibr-dialog-adapter.exe"

for %%I in ("%METRICS_OUTPUT%") do set "METRICS_DIR=%%~dpI"
for %%I in ("%DIALOG_OUTPUT%") do set "DIALOG_DIR=%%~dpI"
if not exist "%METRICS_DIR%" mkdir "%METRICS_DIR%"
if not exist "%DIALOG_DIR%" mkdir "%DIALOG_DIR%"
if errorlevel 1 exit /b 1

set "METRICS_OBJECT=%TEMP%\calibr-metrics-adapter-%RANDOM%-%RANDOM%.obj"
set "DIALOG_OBJECT=%TEMP%\calibr-dialog-adapter-%RANDOM%-%RANDOM%.obj"

where cl >nul 2>nul
if errorlevel 1 (
  echo cl.exe was not found. Run this from a Visual Studio Developer Command Prompt.
  exit /b 1
)

if "%INCLUDE%"=="" (
  echo The Visual C++ environment is not initialized. Run this from a Visual Studio Developer Command Prompt.
  exit /b 1
)

cl /nologo /std:c++17 /EHsc /W4 /WX /O2 /MT /Brepro /Fo"%METRICS_OBJECT%" "%~dp0metrics_main.cpp" /link /Brepro /OUT:"%METRICS_OUTPUT%" pdh.lib psapi.lib
set "BUILD_RESULT=%ERRORLEVEL%"
if exist "%METRICS_OBJECT%" del /q "%METRICS_OBJECT%"
if not "%BUILD_RESULT%"=="0" exit /b %BUILD_RESULT%

cl /nologo /std:c++17 /EHsc /W4 /WX /O2 /MT /Brepro /Fo"%DIALOG_OBJECT%" "%~dp0dialog_main.cpp" /link /Brepro /OUT:"%DIALOG_OUTPUT%" ole32.lib shell32.lib uuid.lib
set "BUILD_RESULT=%ERRORLEVEL%"
if exist "%DIALOG_OBJECT%" del /q "%DIALOG_OBJECT%"
if not "%BUILD_RESULT%"=="0" exit /b %BUILD_RESULT%

for %%I in ("%METRICS_OUTPUT%" "%DIALOG_OUTPUT%") do (
  dumpbin /nologo /dependents "%%~I" | findstr /i /c:"VCRUNTIME" /c:"MSVCP" /c:"ucrtbase" /c:"api-ms-win-crt" >nul
  if not errorlevel 1 (
    echo Dynamic C/C++ runtime dependency detected in %%~I.
    exit /b 1
  )
)

echo Built %METRICS_OUTPUT%
echo Built %DIALOG_OUTPUT%
"%METRICS_OUTPUT%" --self-test
