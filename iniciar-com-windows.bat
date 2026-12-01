@echo off
rem Configura o painel para iniciar com o Windows.
cd /d "%~dp0"
powershell -NoProfile -Command "$s=(New-Object -ComObject WScript.Shell).CreateShortcut([Environment]::GetFolderPath('Startup')+'\Painel Financeiro Demo.lnk'); $s.TargetPath=(Get-Command pythonw).Source; $s.Arguments='servidor.py'; $s.WorkingDirectory='%~dp0'; $s.WindowStyle=7; $s.Save()"
if errorlevel 1 (
  echo Nao foi possivel criar o atalho.
) else (
  echo Configurado para iniciar junto com o Windows.
  start "" pythonw servidor.py
)
pause
