// playground サーバーが生成する文言 (トレースのラベル・エラーメッセージ) の言語。
// ブラウザは API を呼ぶたびに x-playground-lang ヘッダーで画面の言語を送る。ローカルで 1 人が使う前提なので、
// 最後に受け取った言語をサーバー全体で使う。

export type Lang = 'ja' | 'en' | 'zh-CN';
export type Text = Record<Lang, string>;

let current: Lang = 'ja';

export function setLangFromHeader(value: string | string[] | undefined) {
  if (value === 'ja' || value === 'en' || value === 'zh-CN') current = value;
}

export function t(ja: string, en: string, zhCN: string): string {
  return current === 'ja' ? ja : current === 'zh-CN' ? zhCN : en;
}

/**
 * サーバーが自分で残すトレースのラベル。すべての言語を持たせ、画面側が表示のたびに今の言語を選ぶ。
 * watch やコントローラの行は、ブラウザの言語を受け取る前 (起動直後) や言語を切り替えた後にも作られるため。
 */
export function traceLabel(ja: string, en: string, zhCN: string): { label: string; labelI18n: Text } {
  return { label: t(ja, en, zhCN), labelI18n: { ja, en, 'zh-CN': zhCN } };
}
