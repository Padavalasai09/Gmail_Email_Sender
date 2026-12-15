const MAX_ENCODED_WORD_BYTES = 45;

export function encodeMimeHeader(value: string): string {
  const safeValue = value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim();

  if (!/[^\x20-\x7e]/.test(safeValue)) return safeValue;

  const encodedWords: string[] = [];
  let chunk = "";
  let chunkBytes = 0;
  for (const character of safeValue) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (chunk && chunkBytes + characterBytes > MAX_ENCODED_WORD_BYTES) {
      encodedWords.push(toEncodedWord(chunk));
      chunk = "";
      chunkBytes = 0;
    }
    chunk += character;
    chunkBytes += characterBytes;
  }
  if (chunk) encodedWords.push(toEncodedWord(chunk));
  return encodedWords.join("\r\n ");
}

function toEncodedWord(value: string): string {
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}
