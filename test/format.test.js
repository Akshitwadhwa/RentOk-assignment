import test from 'node:test';
import assert from 'node:assert/strict';
import MarkdownIt from 'markdown-it/browser';
import { replyFormatter } from '../src/format.js';

const format = replyFormatter(MarkdownIt);
test('formats emphasis, headings and lists and repairs broken prose', () => {
  const html = format(
    '## Example\n\n- **Bold**\n- crafted/testing**a*-darkness',
  );
  assert.match(html, /<h2>Example<\/h2>/);
  assert.match(html, /<li><strong>Bold<\/strong><\/li>/);
  assert.match(html, /crafted\/testing; a-darkness/);
});
test('preserves code and arithmetic, escapes raw HTML and blocks active links', () => {
  const html = format(
    '`a**b` and 2 ** 3\n\n<script>alert(1)</script>\n\n[x](javascript:alert(1))\n\n![x](https://example.org/a)',
  );
  assert.match(html, /<code>a\*\*b<\/code> and 2 \*\* 3/);
  assert.doesNotMatch(html, /<script|<img|href="javascript:/);
});
