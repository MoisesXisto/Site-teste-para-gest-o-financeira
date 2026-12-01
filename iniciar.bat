@echo off
rem Abre o Painel Financeiro de demonstração.
cd /d "%~dp0"
python servidor.py --abrir
if errorlevel 1 pause
