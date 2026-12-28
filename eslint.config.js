import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

const noComments = {
  meta: {
    type: "problem",
    schema: [],
    messages: { comment: "Only public API JSDoc is allowed." },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          const isJsdoc = comment.type === "Block" && comment.value.startsWith("*");
          const isShebang = comment.type === "Shebang";
          if (!isJsdoc && !isShebang) {
            context.report({ loc: comment.loc, messageId: "comment" });
          }
        }
      },
    };
  },
};

export default defineConfig([
  { ignores: ["coverage", "dist", "reports", ".stryker-tmp"] },
  { linterOptions: { noInlineConfig: true } },
  tseslint.configs.recommended,
  {
    files: ["src/**/*.ts", "test/**/*.ts"],
    plugins: { local: { rules: { "no-comments": noComments } } },
    rules: { "local/no-comments": "error" },
  },
]);
