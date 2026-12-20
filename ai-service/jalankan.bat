@echo off
cd /d "%~dp0"
if not exist .venv python -m venv .venv || goto gagal
call .venv\Scripts\activate.bat
pip install -q -r requirements.txt || goto gagal
python unduh_model.py || goto gagal
uvicorn app:app --host 127.0.0.1 --port 8000
:gagal
pause
