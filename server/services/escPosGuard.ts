/**
 * يفحص أوامر ESC/POS لرفض أوامر الكتابة على ذاكرة NV-RAM / EEPROM / إعدادات المصنع
 * (FS q، GS ( E، GS ( C، GS ( M، وتخزين NV في GS ( L / GS 8 L) مع تخطّي بيانات الصور
 * النقطية `GS v 0` كي لا تُرفض الإيصالات العربية المشروعة (EDGE-12).
 */
export function hasDangerousEscPosSequence(bytes: Buffer | Uint8Array): boolean {
  const len = bytes.length;
  let i = 0;
  while (i < len) {
    const b = bytes[i]!;
    // GS v 0 m xL xH yL yH <raster data>: تخطّ بيانات الصورة النقطية بالكامل فقط عند mode صالح وطول كامل.
    if (b === 0x1d && i + 7 < len && bytes[i + 1] === 0x76 && bytes[i + 2] === 0x30) {
      const m = bytes[i + 3]!;
      const validMode = m <= 3 || (m >= 48 && m <= 51);
      const xBytes = bytes[i + 4]! | (bytes[i + 5]! << 8);
      const yLines = bytes[i + 6]! | (bytes[i + 7]! << 8);
      const dataLen = xBytes * yLines;
      if (validMode && i + 8 + dataLen <= len) {
        i += 8 + dataLen;
        continue;
      }
      return true;
    }
    // FS q (0x1C 0x71) / FS g 1 (0x1C 0x67 0x31): Define NV bit image / write NV user memory.
    if (b === 0x1c && i + 1 < len && bytes[i + 1] === 0x71) {
      return true;
    }
    if (b === 0x1c && i + 2 < len && bytes[i + 1] === 0x67 && bytes[i + 2] === 0x31) {
      return true;
    }
    // GS ( E / GS ( C / GS ( M: User setup / NV user memory / NV customize writes.
    if (
      b === 0x1d &&
      i + 2 < len &&
      bytes[i + 1] === 0x28 &&
      (bytes[i + 2] === 0x45 || bytes[i + 2] === 0x43 || bytes[i + 2] === 0x4d)
    ) {
      return true;
    }
    // GS ( L (pL pH m fn) أو GS 8 L (p1 p2 p3 p4 m fn): حظر وظائف NV graphics (fn 65..69).
    if (b === 0x1d && i + 6 < len && bytes[i + 1] === 0x28 && bytes[i + 2] === 0x4c) {
      const fn = bytes[i + 6]!;
      if (fn >= 65 && fn <= 69) return true;
    }
    if (b === 0x1d && i + 8 < len && bytes[i + 1] === 0x38 && bytes[i + 2] === 0x4c) {
      const fn = bytes[i + 8]!;
      if (fn >= 65 && fn <= 69) return true;
    }
    i += 1;
  }
  return false;
}
