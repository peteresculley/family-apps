import path from 'node:path';
import readline from 'node:readline';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db.js';

export function db() {
  return openDb(path.join(loadConfig().dataDir, 'messages.db'));
}

export function die(msg: string): never {
  console.error(msg);
  process.exit(1);
}

/** Prompt for a value without echoing it to the terminal. */
export function promptHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const write = (rl as any)._writeToOutput;
    (rl as any)._writeToOutput = (s: string) => (s.includes(question) ? write.call(rl, s) : undefined);
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}
