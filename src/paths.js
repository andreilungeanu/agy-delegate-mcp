import process from "node:process";

/** Git Bash writes C:/x as /c/x, which Windows takes for a folder c on the current drive. @param {string} entry */
export const nativePath = (entry) => (process.platform === "win32" ? entry.replace(/^\/([a-z])(?=\/)/i, "$1:") : entry);
