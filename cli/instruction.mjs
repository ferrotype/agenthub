import { readInstruction } from '../shared/instruction-reader.mjs';

export function readFromArchive(args, { stdout = process.stdout, stderr = process.stderr } = {}) {
  try { stdout.write(readInstruction(args)); return 0; }
  catch (error) { stderr.write(`agenthub: ${error.message}\n`); return 1; }
}
