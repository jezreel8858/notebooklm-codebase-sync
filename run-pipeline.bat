@echo off
setlocal EnableExtensions

:: Garante UTF-8 no console do Windows
chcp 65001 >nul

:: Vai para o diretorio onde este .bat esta localizado (sem caminho fixo)
cd /d "%~dp0"

set "SKIP_PAUSE=%NO_PAUSE%"
for %%A in (%*) do if /I "%%~A"=="--no-pause" set "SKIP_PAUSE=1"

:: Verifica se o Node.js esta disponivel
where node >nul 2>&1
if errorlevel 1 (
    echo [ERRO] Node.js nao encontrado no PATH.
    set "RC=1"
    goto :end
)

node "%~dp0pipeline.js" %*
set "RC=%ERRORLEVEL%"

:end
if not "%SKIP_PAUSE%"=="1" (
    echo.
    pause
)
exit /b %RC%
