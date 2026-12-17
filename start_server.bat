@echo off
cd /d "E:/Sign Project S"
start /B python -m uvicorn backend.main:app --host 127.0.0.1 --port 8000 > server.log 2>&1
echo started