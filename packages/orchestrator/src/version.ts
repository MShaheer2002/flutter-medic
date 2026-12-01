import { readFileSync } from "node:fs";

/** From package.json, so the server reports the version that was actually installed. */
export const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8")).version;
