@echo off
rem p1228 の一括ビルド（テスト＋ビルド）。成果物のパスを表示する。
setlocal
cd /d "%~dp0"

if not exist node_modules (
  echo 依存関係をインストールします...
  call npm install
  if errorlevel 1 exit /b 1
)

echo テストを実行します...
call npm test
if errorlevel 1 exit /b 1

echo ビルドします...
call npm run build
if errorlevel 1 exit /b 1

echo.
echo 成果物: %CD%\dist\src\index.js
echo 起動: npm start（.env が必要です）
endlocal
