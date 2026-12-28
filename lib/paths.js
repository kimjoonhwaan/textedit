// 노트/폴더 경로 정규화. 웹 서버와 MCP 서버가 함께 사용한다.

const sanitizeSegment = (segment) =>
  segment
    .normalize("NFC")
    .replace(/[<>:"|?*\u0000-\u001F]/g, "")
    .trim();

export const normalizePath = (input) => {
  if (!input) return null;
  const raw = input.toString().normalize("NFC").trim().replace(/\\/g, "/");
  if (!raw || raw.includes("..")) return null;
  const parts = raw.split("/").map(sanitizeSegment).filter(Boolean);
  if (parts.length === 0) return null;
  // 문자를 제거한 "뒤에" 검사해야 한다. ".:." 는 정리 후 ".." 가 된다.
  if (parts.some((part) => /^[.\s]+$/.test(part))) return null;
  return parts.join("/");
};
