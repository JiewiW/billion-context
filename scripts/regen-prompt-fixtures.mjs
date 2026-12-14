// One-off: regenerate kernel/tests/fixtures/prompt-{function,text,hybrid}-default.txt
// after HOW_TO_COMPRESS_RULES changed (surface-config.test.ts byte-stability).
import { writeFileSync } from "node:fs";
import {
  buildCompressSystemPrompt,
  buildCompressTextSystemPrompt,
  buildCompressHybridSystemPrompt,
} from "../kernel/src/compress-tools.ts";

const out = "kernel/tests/fixtures/";
const write = (name, text) => {
  writeFileSync(out + name, text.replace(/\r\n/g, "\n"), "utf8");
  console.log(name, text.length, "chars");
};
write("prompt-function-default.txt", buildCompressSystemPrompt());
write("prompt-text-default.txt", buildCompressTextSystemPrompt());
write("prompt-hybrid-default.txt", buildCompressHybridSystemPrompt());
