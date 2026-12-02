#!/bin/bash
# p1228 の一括ビルド（テスト＋ビルド）。成果物のパスを表示する。
set -e
cd "$(dirname "$0")"

if [ ! -d node_modules ]; then
  echo "依存関係をインストールします..."
  npm install
fi

echo "テストを実行します..."
npm test

echo "ビルドします..."
npm run build

echo ""
echo "成果物: $(pwd)/dist/src/index.js"
echo "起動: npm start（.env が必要です）"
