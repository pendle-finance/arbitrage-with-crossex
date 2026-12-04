/** Links in the remotely-fetched guide: only web links and in-page anchors go
 * through as written; any other scheme falls back to the guide itself. */
import { describe, expect, it } from 'vitest';
import { absolute, guideParts, localGuide, USER_GUIDE_HTML_URL } from './UserGuideModal';

describe('localGuide', () => {
  const en = async () => 'en';
  const zh = async () => 'zh';
  const loaders = { '../../../docs/USER_GUIDE.md': en, '../../../docs/USER_GUIDE.zh-CN.md': zh };

  it("picks the checkout's copy of each guide", () => {
    expect(localGuide(loaders, 'docs/USER_GUIDE.md')).toBe(en);
    expect(localGuide(loaders, 'docs/USER_GUIDE.zh-CN.md')).toBe(zh);
  });

  it('has none in a build or a test, so the guide is fetched', () => {
    expect(localGuide({}, 'docs/USER_GUIDE.md')).toBeUndefined();
  });
});

describe('guideParts', () => {
  it('starts a chapter at each top heading and drops the rule that closes one', () => {
    expect(guideParts('# Guide\n\nIntro.\n\n---\n\n# Part 1\n\n## 1.1 A\n\nText.\n')).toEqual([
      { title: 'Guide', body: '# Guide\n\nIntro.' },
      { title: 'Part 1', body: '# Part 1\n\n## 1.1 A\n\nText.' },
    ]);
  });

  it('keeps a single-page guide whole', () => {
    expect(guideParts('# Guide\n\n## 1. Setup\n\nText.')).toEqual([{ title: 'Guide', body: '# Guide\n\n## 1. Setup\n\nText.' }]);
  });

  it('never splits on a # line inside a code fence', () => {
    expect(guideParts('# Guide\n\n```\n# not a chapter\n```')).toHaveLength(1);
  });

  it('keeps text above the first heading as an untitled chapter, and skips blank ones', () => {
    expect(guideParts('\n\n# Guide\n\nA.')).toEqual([{ title: 'Guide', body: '# Guide\n\nA.' }]);
    expect(guideParts('Preface.\n\n# Guide\n\nA.')[0]).toEqual({ title: '', body: 'Preface.' });
  });
});

describe('absolute', () => {
  it('sends a script or data link to the guide instead', () => {
    expect(absolute('javascript:alert(1)')).toBe(USER_GUIDE_HTML_URL);
    expect(absolute('data:text/html,x')).toBe(USER_GUIDE_HTML_URL);
  });

  it('keeps web links and anchors, and resolves sibling docs on GitHub', () => {
    expect(absolute('https://www.gate.com/crossex')).toBe('https://www.gate.com/crossex');
    expect(absolute('#setup')).toBe('#setup');
    expect(absolute('./DISCLAIMER.md')).toBe(
      'https://github.com/pendle-finance/arbitrage-with-crossex/blob/main/docs/DISCLAIMER.md',
    );
  });
});
