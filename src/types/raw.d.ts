// `?raw` imports (webpack asset/source in next.config.js; native in vitest).
declare module "*?raw" {
  const source: string;
  export default source;
}
