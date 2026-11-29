@echo off
rem ===========================================================================
rem  Demarre le POS Samer (base PostgreSQL portable + serveur + caisses).
rem  A placer a la RACINE du dossier portable. Layout attendu :
rem    .\runtime\node\        (Node.js portable, node.exe)
rem    .\runtime\pgsql\bin\   (PostgreSQL portable)
rem    .\data\pgdata\         (base initialisee + seedee)
rem    .\app\                 (depot pos-samer avec node_modules)
rem  Laisser cette fenetre OUVERTE : elle fait tourner le POS.
rem ===========================================================================
title POS Samer
setlocal
set "ROOT=%~dp0"
set "PATH=%ROOT%runtime\node;%ROOT%runtime\pgsql\bin;%PATH%"
set "PGDATA=%ROOT%data\pgdata"

rem Disque presque plein : la base, pnpm et la caisse echouent sans message clair
rem (panne du 29/11/2026 : 76 Go laisses dans %TEMP% par un autre programme).
rem Sous 2 Go, on supprime les fichiers temporaires de plus de 7 jours avant tout.
rem Le serveur refait ce nettoyage chaque jour (apps/server/src/modules/sante/disque.ts).
set "LIBRE_GO="
for /f %%G in ('powershell -NoProfile -Command "[math]::Floor((New-Object System.IO.DriveInfo '%~d0').AvailableFreeSpace/1GB)"') do set "LIBRE_GO=%%G"
if defined LIBRE_GO if %LIBRE_GO% LSS 2 (
  echo ATTENTION : il ne reste que %LIBRE_GO% Go sur le disque %~d0. Nettoyage des fichiers temporaires...
  powershell -NoProfile -Command "$l=(Get-Date).AddDays(-7); Get-ChildItem $env:TEMP -Force | Where-Object { $_.Name -notmatch '^(PosSamerApp|possamer-)' -and $_.LastWriteTime -lt $l } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue"
  for /f %%G in ('powershell -NoProfile -Command "[math]::Floor((New-Object System.IO.DriveInfo '%~d0').AvailableFreeSpace/1GB)"') do set "LIBRE_GO=%%G"
)
if defined LIBRE_GO if %LIBRE_GO% LSS 1 (
  echo.
  echo ERREUR : le disque %~d0 est plein, la caisse ne peut pas demarrer.
  echo Liberez de la place ou appelez l'administrateur.
  pause
  exit /b 1
)

echo [1/4] Demarrage de la base de donnees...
pg_ctl -D "%PGDATA%" -l "%ROOT%data\pg.log" -w start
if errorlevel 1 (
  echo    (la base est peut-etre deja demarree, on continue)
)

echo [2/4] Mise a jour de la base de donnees...
cd /d "%ROOT%app"
call pnpm db:migrate
if errorlevel 1 (
  echo ERREUR : la mise a jour de la base a echoue. Le serveur ne sera pas lance.
  pause
  pg_ctl -D "%PGDATA%" stop
  exit /b 1
)

echo [3/4] Ouverture de la caisse dans le navigateur...
start "" http://localhost:5173

echo [4/4] Demarrage du serveur POS + apps (ne fermez pas cette fenetre)...
call pnpm dev

rem Si pnpm dev s'arrete, on stoppe proprement la base.
pg_ctl -D "%PGDATA%" stop
endlocal
