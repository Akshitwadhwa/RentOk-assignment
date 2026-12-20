// Keep raw HTML inert and prevent replies from requesting remote images.
export function replyFormatter(MarkdownIt) {
  const md = new MarkdownIt({ html: false, breaks: true }).disable('image');
  const renderText = md.renderer.rules.text;
  md.renderer.rules.text = (tokens, index, ...args) => {
    // Only repair leftover prose markers after Markdown has parsed code and emphasis.
    tokens[index].content = tokens[index].content
      .replace(/(\p{L})\*\*(?=\p{L})/gu, '$1; ')
      .replace(/(\p{L})\*-(?=\p{L})/gu, '$1-')
      .replace(/(^|\s)\*\*(?=\p{L})/gu, '$1')
      .replace(/(\p{L})\*\*(?=\s|$|[.,!?])/gu, '$1');
    return renderText(tokens, index, ...args);
  };
  return (text) => md.render(text);
}
