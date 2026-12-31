@echo off
title Stream Overlay 3.0 - Local RIST Stats Bridge
echo Starting Stream Overlay Local RIST Stats Bridge...
echo.
echo Configured ports:
echo   Phone / DDNS (obscontrol2.ddns.net) -^> UDP :4050
echo   OBS Media Source                    -^> rist://@127.0.0.1:4052
echo   Overlay 3.0 Stats URL               -^> http://127.0.0.1:4849/stats
echo.
echo Tip: Override ports anytime with flags, e.g.:
echo   start-rist-bridge.bat --listen-port 1968 --obs-port 1970
echo.
node scripts/rist-stats-bridge.js --listen-port 4050 --obs-port 4052 %*
pause
