@echo off
setlocal EnableExtensions
cd /d "%~dp0"

rem EqualizerAPO Manager - avvio con permessi di amministratore.
rem I file di EqualizerAPO stanno in Program Files: senza admin il salvataggio fallisce.

rem Controllo dell'integrita alta (S-1-16-12288): funziona anche se il servizio Server e spento.
whoami /groups | findstr /C:"S-1-16-12288" >nul 2>&1
if errorlevel 1 (
    echo Richiesta dei permessi di amministratore...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b
)

where python >nul 2>&1
if errorlevel 1 (
    echo.
    echo Python non trovato nel PATH. Installa Python 3 oppure avvia server.py a mano.
    echo.
    pause
    exit /b 1
)

title EqualizerAPO Manager - server (chiudi questa finestra per fermare)
echo.
echo  EqualizerAPO Manager
echo  ---------------------------------------------
python "%~dp0server.py" --open
if errorlevel 1 pause
