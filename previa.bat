@echo off
rem Prévia do painel sem login, acessível apenas neste computador.
cd /d "%~dp0"
echo Previa do painel: http://127.0.0.1:8051
python servidor.py --previa --abrir
pause
