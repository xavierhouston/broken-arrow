@echo off
rem Starts all of Nexora on this PC with no network connection and no Docker:
rem the AI server (llama.cpp on the GPU, :8680) in its own window, then the API server (:8679) here.
rem VS Code connects to http://127.0.0.1:8679, the default. Same as start-api-server.cmd, which starts both.
call "%~dp0start-api-server.cmd" %*
