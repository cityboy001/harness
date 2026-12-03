import { PublicError } from "./models.mjs";

export function readTextField(value, label, max, min = 1) {
  const result = typeof value === "string" ? value.trim() : "";
  if (result.length < min || result.length > max)
    throw new PublicError(
      400,
      label + "长度应为 " + min + "–" + max + " 个字符。",
    );
  return result;
}
