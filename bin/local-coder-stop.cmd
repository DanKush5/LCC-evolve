@echo off
rem Stops the local model and everything lc started (task processes, test browsers; running lc VMs are turned off).
call "%~dp0lc.cmd" stop %*
