// ==========================================
// ギルド指紋（未信頼ギルドの応答への識別子付与）
// ==========================================
// 未信頼ギルドへの応答がどのギルド向けのものか後から照合
// できるよう、ギルド ID の sha256 先頭8桁を短い識別子として
// 末尾に付ける。付けるかどうか（未信頼ギルドのときだけ）の
// 判断は呼び出し側で行う。

import { createHash } from "node:crypto";

// ギルド ID から決定的な指紋（sha256 hex の先頭8桁）を作る。
export function guildFingerprint(guildId: string): string {
  return createHash("sha256").update(guildId).digest("hex").slice(0, 8);
}

// 本文の末尾に識別子行を付ける。
export function withFingerprint(text: string, guildId: string): string {
  return `${text}\n（識別子: ${guildFingerprint(guildId)}）`;
}
