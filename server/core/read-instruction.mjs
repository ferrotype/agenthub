#!/usr/bin/env node
// Compatibility for commands already issued before the public instruction CLI.
import { readInstruction } from '../../shared/instruction-reader.mjs';
try { process.stdout.write(readInstruction(process.argv.slice(2))); }
catch (error) { process.stderr.write(`agenthub: ${error.message}\n`); process.exitCode = 1; }
