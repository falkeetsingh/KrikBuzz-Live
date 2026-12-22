const { transformSync } = require("esbuild");

module.exports = {
  process(source, sourcePath, { supportsStaticESM }) {
    const result = transformSync(source, {
      format: supportsStaticESM ? "esm" : "cjs",
      loader: "ts",
      sourcefile: sourcePath,
      target: "node20",
    });

    return { code: result.code };
  },
};
