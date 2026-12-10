import { useSyncExternalStore } from 'react';

export type Lang = 'ja' | 'en';

/** 言語ごとの文言 (辞書・定数テーブル用)。描画時に tr() で取り出す */
export type Text = { ja: string; en: string };

const STORAGE_KEY = 'k8s-playground.lang';

function initialLang(): Lang {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (saved === 'ja' || saved === 'en') return saved;
  return navigator.language.toLowerCase().startsWith('ja') ? 'ja' : 'en';
}

let lang: Lang = initialLang();
const listeners = new Set<() => void>();
document.documentElement.lang = lang;

export function setLang(next: Lang) {
  lang = next;
  localStorage.setItem(STORAGE_KEY, next);
  document.documentElement.lang = next;
  listeners.forEach((l) => l());
}

export function getLang(): Lang {
  return lang;
}

/** 言語が切り替わったら再描画する。App で購読しているので、配下のコンポーネントは t() を呼ぶだけでよい */
export function useLang(): Lang {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => lang,
  );
}

/**
 * 現在の言語の方を返す (文字列でも JSX でもよい)。
 * 描画中に呼ぶこと。モジュールのトップレベルで呼ぶと読み込み時の言語に固定される
 */
export function t<T>(ja: T, en: T): T {
  return lang === 'ja' ? ja : en;
}

export function tr(text: Text): string {
  return text[lang];
}

/** playground サーバーが生成する文言 (トレースのラベル・API のメッセージ) の言語を合わせるためのヘッダー */
export function langHeader(): Record<string, string> {
  return { 'x-playground-lang': lang };
}
