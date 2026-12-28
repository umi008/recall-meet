import { createInterface } from "node:readline/promises";
import { Writable, type Readable } from "node:stream";

export interface Prompter {
  ask: (question: string, secret?: boolean) => Promise<string>;
  close: () => void;
}

/** Creates a line prompter whose secret answers are never echoed to the output. */
export function createPrompter(
  input: Readable & { isTTY?: boolean },
  output: NodeJS.WritableStream,
  terminal: boolean = input.isTTY === true,
): Prompter {
  let muted = false;
  const sink = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) output.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input, output: sink, terminal });
  return {
    ask: async (question, secret = false) => {
      const pending = rl.question(question);
      muted = secret;
      try {
        return await pending;
      } finally {
        if (secret) {
          muted = false;
          output.write("\n");
        }
      }
    },
    close: () => rl.close(),
  };
}
