declare module '*.mjs' {
  export function normalizeLanguage(tag: string): string
  export function guessLanguage(text: string): string
  export function highlightInto(container: HTMLElement, text: string, language: string): void
  export function createParser(): { add(record: unknown, sourceLine: number): void; finish(): unknown }
  export function classifyUserText(text: string, options?: { isMeta?: boolean }): { kind: string; text?: string; title?: string }
}
