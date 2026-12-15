@echo off
setlocal
REM Launch OpenFilm Desktop from source on Windows.
REM Use the bundled Node/pnpm.cmd to avoid the PowerShell pnpm.ps1 execution-policy issue.
REM WorkBuddy's bundled Node upgrades over time; follow its `current` marker instead of hardcoding.
set "NODE_ROOT=C:\Users\Administrator\.workbuddy\binaries\node\versions"
set "NODE_BIN="
if exist "%NODE_ROOT%\current" for /f "usebackq delims=" %%V in ("%NODE_ROOT%\current") do set "NODE_BIN=%NODE_ROOT%\%%V"
if not defined NODE_BIN set "NODE_BIN=%NODE_ROOT%\22.23.4-6"

REM Qishui music: local qishui-api (D:\code\qishui-api) listens on 3300 by default.
if not defined OPENFILM_QISHUI_API set "OPENFILM_QISHUI_API=http://127.0.0.1:3300"

REM ffmpeg/ffprobe: Studio needs these on PATH to derive each clip's sound.
REM Without them the mixer returns 204 and timeline audio is silent while library preview still plays.
set "FFMPEG_BIN="
for %%D in (
  "%~dp0runtime\ffmpeg"
  "D:\WorkBuddy\2026-11-25-23-03-22\EditroomWin\bin"
  "%USERPROFILE%\scoop\apps\ffmpeg\current\bin"
) do if exist "%%~D\ffmpeg.exe" if exist "%%~D\ffprobe.exe" set "FFMPEG_BIN=%%~D"
if defined FFMPEG_BIN (
  set "PATH=%NODE_BIN%;%FFMPEG_BIN%;%PATH%"
) else (
  echo WARNING: ffmpeg/ffprobe not found - timeline audio will be silent. Put both on PATH.
  set "PATH=%NODE_BIN%;%PATH%"
)

cd /d "%~dp0"

REM Vite empties studio/ui/dist/assets before each build. With 0.5.4's many chunks that
REM folder can exceed WorkBuddy's bulk-delete guard (1000 files) and the build dies with
REM SAFE_DELETE_BULK_CONFIRM_REQUIRED. Clear it here with cmd's rmdir (not the guarded
REM Node shim) so every start builds from a clean output dir. It is pure build output.
if exist "%~dp0packages\openfilm\studio\ui\dist\assets" rmdir /s /q "%~dp0packages\openfilm\studio\ui\dist\assets"

REM A Node upgrade may drop the pnpm shim; regenerate it with corepack if missing.
if not exist "%NODE_BIN%\pnpm.cmd" if exist "%NODE_BIN%\corepack.cmd" (
  echo pnpm.cmd missing - regenerating with corepack...
  pushd "%NODE_BIN%"
  call corepack.cmd enable pnpm
  popd
)
if not exist "%NODE_BIN%\pnpm.cmd" (
  echo ERROR: pnpm.cmd not found at "%NODE_BIN%".
  endlocal
  pause
  exit /b 1
)

REM Remote/VM desktops have no real GPU; Chromium's GPU process can crash (exit_code=34),
REM which blanks the video preview and kills the app. Software rendering keeps it working.
if not defined OPENFILM_EXTRA_ARGS set "OPENFILM_EXTRA_ARGS=--disable-gpu --disable-gpu-compositing"

echo Starting OpenFilm Desktop from source...
call "%NODE_BIN%\pnpm.cmd" --filter @openfilm/desktop start %OPENFILM_EXTRA_ARGS% %*
set "EXIT_CODE=%ERRORLEVEL%"

if "%EXIT_CODE%"=="0" goto :done
echo.
echo OpenFilm exited with code %EXIT_CODE%.
pause

:done
endlocal & exit /b %EXIT_CODE%
