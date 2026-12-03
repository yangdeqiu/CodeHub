import { Lexer } from 'marked'
import type { Token, Tokens } from 'marked'
import { defineComponent, h } from 'vue'
import type { VNodeChild } from 'vue'

const entities = new Map([
  ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"], ['nbsp', '\u00a0'],
  ['ndash', '–'], ['mdash', '—'], ['hellip', '…'], ['copy', '©'], ['reg', '®'],
])

function decodeEntities(text: string): string {
  // 这里只解码文本，后续仍由 Vue 创建文本节点。
  return text.replace(/&(#(?:[0-9]+|[xX][0-9a-fA-F]+)|[a-zA-Z]+);/g, (raw: string, entity: string) => {
    if (!entity.startsWith('#')) return entities.get(entity) ?? raw
    const digits = entity.slice(1)
    const hex = digits[0]?.toLowerCase() === 'x'
    const value = Number.parseInt(hex ? digits.slice(1) : digits, hex ? 16 : 10)
    if (value === 0 || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return '\ufffd'
    return String.fromCodePoint(value)
  })
}

function renderTokens(tokens: Token[] = []): VNodeChild[] {
  return tokens.map(renderToken)
}

function renderRow(cells: Tokens.TableCell[], header: boolean) {
  return h('tr', cells.map(cell => h(header ? 'th' : 'td', {
    scope: header ? 'col' : undefined,
    style: cell.align ? { textAlign: cell.align } : undefined,
  }, renderTokens(cell.tokens))))
}

function literalBlock(text: string) {
  return h('p', { class: 'reply-literal' }, text)
}

function renderToken(token: Token): VNodeChild {
  switch (token.type) {
    case 'space':
    case 'def':
      return null
    case 'heading':
      return h('h' + token.depth, renderTokens(token.tokens))
    case 'paragraph':
      return h('p', renderTokens(token.tokens))
    case 'blockquote':
      return h('blockquote', renderTokens(token.tokens))
    case 'list': {
      const items: Tokens.ListItem[] = token.items
      const children = items.map(item => h('li', renderTokens(item.tokens)))
      return token.ordered ? h('ol', { start: token.start }, children) : h('ul', children)
    }
    case 'table': {
      const rows: Tokens.TableCell[][] = token.rows
      return h('div', { class: 'reply-table', tabindex: 0 }, [
        h('table', [h('thead', [renderRow(token.header, true)]), h('tbody', rows.map(row => renderRow(row, false)))]),
      ])
    }
    case 'hr':
      return h('hr')
    case 'br':
      return h('br')
    case 'code':
      return h('pre', { tabindex: 0 }, [h('code', token.text)])
    case 'codespan':
      return h('code', token.text)
    case 'strong':
    case 'em':
    case 'del':
      return h(token.type, renderTokens(token.tokens))
    case 'link':
      return h('span', { title: token.autolink ? token.href : decodeEntities(token.href) }, renderTokens(token.tokens))
    case 'image':
      return decodeEntities(token.text)
    case 'html':
      return token.block ? literalBlock(token.raw) : token.raw
    case 'text':
      if (token.tokens) return renderTokens(token.tokens)
      return token.escaped ? token.text : decodeEntities(token.text)
    case 'escape':
      return token.text
    default:
      return token.raw
  }
}

export default defineComponent({
  name: 'ReplyMarkdown',
  props: { text: { type: String, required: true } },
  setup(props) {
    return () => {
      let children: VNodeChild[]
      try {
        children = renderTokens(Lexer.lex(props.text, { gfm: true, breaks: true }))
      } catch {
        // 当词法分析无法处理当前片段时，保留可读的原文。
        children = [literalBlock(props.text)]
      }
      return h('div', { class: 'reply-markdown' }, children)
    }
  },
})
