@echo off
rem Starts the local model server, then your harness (Claude Code or Codex) in the current folder.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\start.ps1" %*
