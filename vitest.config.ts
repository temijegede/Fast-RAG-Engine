/**
 * Vitest config: run only the TypeScript sources, so compiled copies left in
 * dist/ by `npm run build` aren't picked up and run a second time.
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
  },
});
