import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router';
import type { SetupStatusDto } from '../api/client.js';
import { useService } from '../api/query.js';
import { useLocale } from '../i18n/LocaleProvider.js';
import './setup.css';

const COPY = {
  zh: {
    title: '尚未配置 AI 执行模型',
    desc: 'Markdown 工作区与本地存储已就绪；配置任一 API Key 或本地 CLI 后即可启用自动研判与对话。',
    configureBtn: '前往引导配置 (1 步完成)',
    dismissBtn: '暂不提示',
  },
  en: {
    title: 'AI Model Not Configured Yet',
    desc: 'Your local Markdown workspace is ready. Connect an API key or local CLI whenever you want AI judgment and chat.',
    configureBtn: 'Complete 1-Step Setup',
    dismissBtn: 'Dismiss',
  },
} as const;

export function SetupOnboardingBanner({ initialStatus }: { initialStatus?: SetupStatusDto }) {
  const { locale } = useLocale();
  const copy = COPY[locale];
  const { pathname } = useLocation();
  const service = useService() as { api?: ReturnType<typeof useService>['api']; scope?: unknown } | null;
  const api = service?.api;

  const [status, setStatus] = useState<SetupStatusDto | null>(initialStatus ?? null);

  useEffect(() => {
    if (!api || typeof api.readSetupStatus !== 'function') return;
    let active = true;
    void api.readSetupStatus()
      .then((res) => {
        if (active) setStatus(res);
      })
      .catch(() => {
        // Non-blocking banner degrades silently if endpoint is unavailable.
      });
    return () => {
      active = false;
    };
  }, [api, pathname]);

  if (!status || !status.needs_setup || status.dismissed || pathname === '/setup') {
    return null;
  }

  async function handleDismiss() {
    if (!api || typeof api.dismissSetup !== 'function') return;
    try {
      const next = await api.dismissSetup();
      setStatus(next);
    } catch {
      setStatus((prev) => (prev ? { ...prev, dismissed: true } : prev));
    }
  }

  return (
    <div className="setup-onboarding-banner" role="region" data-testid="setup-onboarding-banner">
      <div>
        <strong>{copy.title}</strong>
        <div>{copy.desc}</div>
      </div>
      <div className="actions">
        <Link className="primary" to="/setup">{copy.configureBtn}</Link>
        {api && typeof api.dismissSetup === 'function' && (
          <button type="button" onClick={() => void handleDismiss()}>{copy.dismissBtn}</button>
        )}
      </div>
    </div>
  );
}
