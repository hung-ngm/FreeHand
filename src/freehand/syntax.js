import hljs from "highlight.js"

export const highlight = (code, lexer) =>
  hljs.getLanguage(lexer) ? hljs.highlight(code, { language: lexer, ignoreIllegals: true }).value : null
