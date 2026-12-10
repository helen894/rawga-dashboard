@echo off
REM 아마란스 결재 -> 자금 대시보드 예정 적재.
REM 평일 10:00 예약작업(rawga-a10-approval-plan)이 이 파일을 호출한다.
REM node 를 작업으로 직접 걸면 stderr 가 어디에도 안 남아 실패 원인을 못 찾는다 - 래퍼로 전부 남긴다.
setlocal
set "LOG=%LOCALAPPDATA%\rawga\a10-approval-plan.run.log"
if not exist "%LOCALAPPDATA%\rawga" mkdir "%LOCALAPPDATA%\rawga"
cd /d "%~dp0.."
echo ===== %DATE% %TIME% =====>>"%LOG%"
"C:\Program Files\nodejs\node.exe" "scripts\a10-approval-plan-ingest.mjs" --go >>"%LOG%" 2>&1
echo [exit %ERRORLEVEL%]>>"%LOG%"
endlocal
