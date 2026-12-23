@echo off
rem NetViz: starts the simulator helper (no window) and opens NetViz in its own window.
rem Closing the NetViz window stops the helper and any simulation that is still running.
rem Uses the Python in the "python" folder next to this file; without it, a Python 3 installed on the PC.
rem Log: %TEMP%\netviz-runs\helper.log
setlocal
set "HERE=%~dp0"

if exist "%HERE%python\pythonw.exe" (start "" "%HERE%python\pythonw.exe" "%HERE%serve.py" --app & exit /b 0)

rem An installed Python. "python" may also be Windows' placeholder that only opens the Microsoft Store:
rem it is used only when it really runs.
py -3 -c "import sys" >nul 2>nul && (start "" pyw -3 "%HERE%serve.py" --app & exit /b 0)
python -c "import sys" >nul 2>nul && (start "NetViz helper" /min python "%HERE%serve.py" --app & exit /b 0)

echo NetViz needs Python 3, and the "python" folder that comes with NetViz is missing.
echo Unzip NetViz again (with its python folder), or install Python from https://www.python.org/downloads/
echo (tick "Add python.exe to PATH"), then double-click NetViz.bat again.
pause
exit /b 1
