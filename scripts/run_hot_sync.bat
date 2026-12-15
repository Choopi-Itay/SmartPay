@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion

set "PROJECT_DIR=C:\Users\User\SmartPay"
set "SCRIPT_PATH=%PROJECT_DIR%\scripts\hot_club.py"
set "LOG_FILE=%PROJECT_DIR%\sync_hot.log"

cd /d "%PROJECT_DIR%"

if exist "%PROJECT_DIR%\out_hot" rmdir /s /q "%PROJECT_DIR%\out_hot"
if exist "%PROJECT_DIR%\scripts\out_hot" rmdir /s /q "%PROJECT_DIR%\scripts\out_hot"

echo [%date% %time%] Starting HOT club sync (--no-files)... >> "%LOG_FILE%"

py "%SCRIPT_PATH%" --no-files >> "%LOG_FILE%" 2>&1
set "EXIT_CODE=!ERRORLEVEL!"

if !EXIT_CODE! NEQ 0 (
    echo [%date% %time%] Requests sync failed with code !EXIT_CODE!. Trying --browser --no-files... >> "%LOG_FILE%"
    py "%SCRIPT_PATH%" --browser --no-files >> "%LOG_FILE%" 2>&1
    set "EXIT_CODE=!ERRORLEVEL!"
)

if exist "%PROJECT_DIR%\out_hot" rmdir /s /q "%PROJECT_DIR%\out_hot"
if exist "%PROJECT_DIR%\scripts\out_hot" rmdir /s /q "%PROJECT_DIR%\scripts\out_hot"

echo [%date% %time%] Finished HOT club sync with code !EXIT_CODE!. >> "%LOG_FILE%"
echo. >> "%LOG_FILE%"
exit /b !EXIT_CODE!