import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { createPrompter } from "../src/prompt.ts";

function setup(terminal: boolean) {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks: string[] = [];
  output.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
  const prompter = createPrompter(input, output, terminal);
  return { input, prompter, written: () => chunks.join("") };
}

describe("createPrompter", () => {
  it("echoes a plain answer and returns it", async () => {
    const { input, prompter, written } = setup(true);
    const answer = prompter.ask("Region: ");
    input.write("eu-central-1\n");
    expect(await answer).toBe("eu-central-1");
    expect(written()).toContain("Region: ");
    expect(written()).toContain("eu-central-1");
    prompter.close();
  });

  it("never echoes a secret answer but still prints the prompt and a newline", async () => {
    const { input, prompter, written } = setup(true);
    const answer = prompter.ask("API key: ", true);
    input.write("super-secret-value\n");
    expect(await answer).toBe("super-secret-value");
    expect(written()).toContain("API key: ");
    expect(written()).not.toContain("super");
    expect(written().endsWith("\n")).toBe(true);
    prompter.close();
  });

  it("echoes again after a secret answer", async () => {
    const { input, prompter, written } = setup(true);
    const secret = prompter.ask("Key: ", true);
    input.write("hidden\n");
    await secret;
    const plain = prompter.ask("Region: ");
    input.write("visible-region\n");
    expect(await plain).toBe("visible-region");
    expect(written()).toContain("visible-region");
    expect(written()).not.toContain("hidden");
    prompter.close();
  });

  it("reads piped input without a terminal", async () => {
    const { input, prompter } = setup(false);
    const answer = prompter.ask("Key: ", true);
    input.write("piped\n");
    expect(await answer).toBe("piped");
    prompter.close();
  });
});
