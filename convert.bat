@echo off
rem Convert schematic images / PDFs without the web page: drop files on this bat, or  convert.bat file1.png [file2.pdf ...]
cd /d "%~dp0"
if "%~1"=="" (echo Usage: convert.bat ^<image or pdf^> [more files] [--name project] & pause & exit /b 1)
node server\cli.js convert %*
pause
