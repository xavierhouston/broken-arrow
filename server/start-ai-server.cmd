@echo off
rem Starts the Nexora AI server (llama.cpp on the GPU) on http://127.0.0.1:8680, through its supervisor on :8681.
rem The supervisor starts the AI server again if it crashes, and lets admins turn it on and off in the admin console.
rem The API server in Docker forwards the IDE's requests to the AI server.
cd /d "%~dp0ai-server"
node src\supervisor.mjs %*
