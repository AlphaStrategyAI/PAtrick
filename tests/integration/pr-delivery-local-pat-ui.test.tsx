import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { expect, test, vi } from 'vitest';
import { safeGithubPrUrl } from '../../apps/web/src/features/work/contracts.js';
import { ScopeApprovalSignIn } from '../../apps/web/src/features/work/WorkScopeApproval.js';
import { LocaleProvider } from '../../apps/web/src/i18n/LocaleProvider.js';

test('ScopeApprovalSignIn renders Local Owner Confirm when localConfirmAvailable is true and Passkey when false, and safeGithubPrUrl rejects unsafe URLs', () => {
  expect(safeGithubPrUrl('https://github.com/personal-owner/my-plans/pull/42'))
    .toBe('https://github.com/personal-owner/my-plans/pull/42');
  expect(safeGithubPrUrl('javascript:alert(1)')).toBeNull();
  expect(safeGithubPrUrl('https://evil.example/personal-owner/my-plans/pull/42')).toBeNull();
  expect(safeGithubPrUrl('http://github.com/personal-owner/my-plans/pull/42')).toBeNull();

  function renderSignIn(language: string, localConfirmAvailable: boolean) {
    vi.stubGlobal('navigator', { languages: [language] });
    try {
      return renderToStaticMarkup(createElement(MemoryRouter, null,
        createElement(LocaleProvider, {
          account: null,
          children: createElement(ScopeApprovalSignIn, {
            busy: false,
            localConfirmAvailable,
            onLocalConfirm() {},
            onSignIn() {},
            onCancel() {},
          }),
        })));
    } finally {
      vi.unstubAllGlobals();
    }
  }

  expect(renderSignIn('en-US', true)).toContain('Confirm as Local Owner');
  expect(renderSignIn('en-US', true)).toContain('data-testid="local-owner-confirm"');
  expect(renderSignIn('zh-CN', true)).toContain('以本机所有者身份确认');
  expect(renderSignIn('en-US', false)).toContain('Sign in with a passkey');
  expect(renderSignIn('zh-CN', false)).toContain('使用通行密钥登录');
  expect(renderSignIn('en-US', false)).not.toContain('Confirm as Local Owner');
});
