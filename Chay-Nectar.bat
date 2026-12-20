@echo off
setlocal
cd /d "%~dp0"

if exist "src-tauri\target\release\nectar.exe" (
    start "" "src-tauri\target\release\nectar.exe"
    exit
)

if exist "src-tauri\target\debug\nectar.exe" (
    start "" "src-tauri\target\debug\nectar.exe"
    exit
)

echo Dang bien dich Nectar, vui long doi...
call npx tauri dev
