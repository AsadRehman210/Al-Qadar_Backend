import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["node_modules/**", "dist/**", "uploads/**", "postman/**", "scripts/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    rules: {
      // TypeScript already reports unknown names.
      "no-undef": "off",
      // require() is used on purpose to load a module late and break import cycles.
      "@typescript-eslint/no-require-imports": "off",
      // ErrorCode deliberately maps many names to the same HTTP-like number.
      "@typescript-eslint/no-duplicate-enum-values": "off",
      // Counted and reduced over time; a warning keeps new ones visible.
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", caughtErrors: "none", ignoreRestSiblings: true }],
    },
  },
);
