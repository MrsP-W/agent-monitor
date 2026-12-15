declare module '*tooltrace/index.js' {
  export function redactText(value: string, options?: { maxTextLength?: number }): { text: string }
}
