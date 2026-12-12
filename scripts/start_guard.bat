@echo off
set HTTP_PROXY=
set http_proxy=
set HTTPS_PROXY=
set https_proxy=
set ALL_PROXY=
set all_proxy=
cd /d "%~dp0.."
start "" "C:\Users\Administrator\AppData\Local\Programs\Python\Python312\pythonw.exe" -B scripts\preview_guard.py
