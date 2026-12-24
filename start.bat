@echo off
rem Schematic Import launcher. Needs Node.js 18+, KiCad 9 and Claude Code CLI (logged in).
rem Keep this file ASCII-only: cmd misreads lines after UTF-8 text.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 18+ is required: https://nodejs.org & pause & exit /b 1)
node server\index.js %*
if errorlevel 1 pause
