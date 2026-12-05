// Reads a line from the terminal without echoing it (for passwords), or reads one line
// from stdin when it is not a terminal and --password-stdin was given.
import { stdin, stdout } from 'node:process';
import { UserError } from './store.js';

export function hiddenPrompt(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!stdin.isTTY) {
      reject(new UserError('no terminal: run this in a terminal, or pipe the password with --password-stdin'));
      return;
    }
    // Raw mode (no echo) goes on BEFORE the question is shown, so nothing typed the
    // moment the prompt appears can be echoed.
    stdin.setRawMode(true);
    stdout.write(question);
    let value = '';
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          done();
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          done();
          reject(new UserError('cancelled'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
    };
    const done = () => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\n');
    };
    stdin.on('data', onData);
  });
}

/** One line from piped stdin (e.g. `printf '%s\n' "$PW" | npm run users:create -- ... --password-stdin`). */
export async function readStdinLine(): Promise<string> {
  let data = '';
  stdin.setEncoding('utf8');
  for await (const chunk of stdin) {
    data += chunk;
    if (data.includes('\n') || data.length > 4096) break;
  }
  return data.split(/\r?\n/)[0] ?? '';
}
