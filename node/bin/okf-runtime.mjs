#!/usr/bin/env node
import { main } from "../src/cli.mjs";

// main() is synchronous for the 14 data commands and returns a
// Promise<number> for the async `mcp` stdio server.
const code = main(process.argv.slice(2));
process.exitCode = code instanceof Promise ? await code : code;
