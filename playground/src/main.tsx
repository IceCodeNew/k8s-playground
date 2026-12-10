import { createRoot } from 'react-dom/client';
import './index.css';
import { t } from './lib/i18n';
import { loadConfig } from './lib/config';
import { App } from './App';

const root = createRoot(document.getElementById('root')!);

loadConfig()
  .then(() => root.render(<App />))
  .catch((err: unknown) => {
    root.render(
      <div className="p-8 text-red-700">
        {t('playground サーバーから設定を取得できませんでした', 'Could not load the configuration from the playground server')}: {err instanceof Error ? err.message : String(err)}
      </div>,
    );
  });
