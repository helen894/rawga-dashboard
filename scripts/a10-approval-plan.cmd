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
set "RC=%ERRORLEVEL%"
echo [exit %RC%]>>"%LOG%"
REM 종료코드를 그대로 돌려준다. 안 그러면 래퍼가 항상 0 으로 끝나서
REM schtasks /query 의 '마지막 결과' 가 늘 0 이 된다 - 비밀값이 없어 죽은 날도
REM 성공으로 보였다(2026-12-10 10:00). 로그를 열어봐야만 실패를 알 수 있었다.
endlocal & exit /b %RC%
