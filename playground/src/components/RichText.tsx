import { Fragment } from 'react';

/**
 * 予想文などの平文 (1 本の文字列) を読みやすく並べ直す。文字は削らず、区切りの「。」「. 」だけを落とす。
 * - 先頭の HTTP ステータス (「201。」「422 "…"」「409 AlreadyExists。」) をバッジにする
 * - 文ごとに分けて箇条書きにする (日本語は「。」、英語は「. 」のあとが大文字・数字・引用符。"…" の中では分けない)
 * - "…" で囲んだ部分 (API が返した実際の文言) と `…` を等幅で表示する。
 *   API の文言は中に " を含むことが多い ("deployments.apps "web" already exists") ので、入れ子を数えて外側の対だけを使う
 */

const STATUS_RE = /^(\d{3})(?:\s+([A-Z][A-Za-z]+(?:\s[A-Z][A-Za-z]+)?))?(?:\s*[。、，.,:：]\s*|\s+(?=["“])|$)/;

const ABBREVIATIONS = new Set(['e.g', 'i.e', 'etc', 'vs', 'approx', 'cf', 'no', 'fig']);

type Seg = { text: string; quoted: boolean };

/** 入れ子の " の前に来る文字 (空白や括弧のあとの " は中の引用の始まり) */
const NESTED_OPEN_PREV = /[\s([{:,=]/;
/** 中の引用の始まりなら、直後は語の始まり */
const NOT_WORD_START = /[\s.,;:)\]}。、]/;

/** 平文と "…" の区間に分ける。"…" の中の " と \" は文字としてそのまま残す */
export function segments(text: string): Seg[] {
  const out: Seg[] = [];
  let buf = '';
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && text[i + 1] === '"') {
      buf += depth > 0 ? '"' : '\\"';
      i++;
      continue;
    }
    if (c !== '"') {
      buf += c;
      continue;
    }
    const prev = text[i - 1] ?? ' ';
    const next = text[i + 1] ?? ' ';
    if (depth === 0) {
      if (buf) out.push({ text: buf, quoted: false });
      buf = '';
      depth = 1;
    } else if (NESTED_OPEN_PREV.test(prev) && next === '"') {
      // 文言の中の空文字列 ""
      buf += '""';
      i++;
    } else if (NESTED_OPEN_PREV.test(prev) && !NOT_WORD_START.test(next)) {
      buf += '"';
      depth++;
    } else {
      depth--;
      if (depth === 0) {
        out.push({ text: buf, quoted: true });
        buf = '';
      } else buf += '"';
    }
  }
  // 閉じていない " は平文に戻す
  if (depth > 0) buf = `"${buf}`;
  if (buf) out.push({ text: buf, quoted: false });
  return out;
}

/** 平文の中の文の切れ目で分ける。nextChar は次の区間の先頭 ("…" が続くなら ") */
function splitPlain(text: string, nextChar: string): string[] {
  const parts: string[] = [];
  let buf = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '。') {
      parts.push(buf);
      buf = '';
      continue;
    }
    if (c === '.') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      const nc = j < text.length ? text[j] : nextChar;
      if (j > i + 1 && /[A-Z0-9"'`(“‘]/.test(nc)) {
        const word = (/(\S+)$/.exec(buf)?.[1] ?? '').toLowerCase();
        if (!ABBREVIATIONS.has(word)) {
          parts.push(buf);
          buf = '';
          i = j - 1;
          continue;
        }
      }
    }
    buf += c;
  }
  parts.push(buf);
  return parts;
}

/** 区間の並びを文ごとにまとめる */
export function sentences(segs: Seg[]): Seg[][] {
  const out: Seg[][] = [[]];
  segs.forEach((s, k) => {
    if (s.quoted) {
      out[out.length - 1].push(s);
      return;
    }
    const next = segs[k + 1];
    const parts = splitPlain(s.text, next ? (next.quoted ? '"' : (next.text[0] ?? '')) : '');
    parts.forEach((p, i) => {
      if (i > 0) out.push([]);
      if (p) out[out.length - 1].push({ text: p, quoted: false });
    });
  });
  // 文の前後の空白を落とし、空の文を除く
  const list = out
    .map((sent) =>
      sent
        .map((s, i) => {
          if (s.quoted) return s;
          let text = s.text;
          if (i === 0) text = text.trimStart();
          if (i === sent.length - 1) text = text.trimEnd();
          return { ...s, text };
        })
        .filter((s) => s.quoted || s.text !== ''),
    )
    .filter((sent) => sent.length > 0);
  // 箇条書きにするときは、最後の文の終わりの「.」「。」も (ほかの文と同じく) 落とす
  const tail = list.length > 1 ? list[list.length - 1].at(-1) : undefined;
  if (tail && !tail.quoted) tail.text = tail.text.replace(/(?<!\.)[.。]$/, '');
  return list;
}

/** 平文の中の `…` を等幅に */
function Plain({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`)/g);
  return (
    <>
      {parts.map((p, i) => (p.length >= 2 && p.startsWith('`') && p.endsWith('`') ? <code key={i}>{p.slice(1, -1)}</code> : <Fragment key={i}>{p}</Fragment>))}
    </>
  );
}

function Sentence({ segs }: { segs: Seg[] }) {
  return (
    <>
      {segs.map((s, i) => (s.quoted ? <code key={i}>{s.text === '' ? '""' : s.text}</code> : <Plain key={i} text={s.text} />))}
    </>
  );
}

export function StatusPill({ code, reason }: { code: number; reason?: string }) {
  const color = code < 300 ? 'bg-emerald-100 text-emerald-800' : code < 400 ? 'bg-sky-100 text-sky-800' : code < 500 ? 'bg-amber-100 text-amber-900' : 'bg-rose-100 text-rose-800';
  return (
    <span className={`inline-block shrink-0 rounded px-1.5 py-px font-mono text-[11px] leading-5 font-semibold whitespace-nowrap ${color}`}>
      {code}
      {reason ? ` ${reason}` : ''}
    </span>
  );
}

export function RichText({ text }: { text: string }) {
  const m = STATUS_RE.exec(text);
  const list = sentences(segments(m ? text.slice(m[0].length) : text));
  const body =
    list.length > 1 ? (
      <ul className="kc-points space-y-0.5">
        {list.map((segs, i) => (
          <li key={i} className="flex gap-2">
            <span aria-hidden className="mt-[0.6em] h-1 w-1 shrink-0 rounded-full bg-slate-400" />
            <span className="min-w-0">
              <Sentence segs={segs} />
            </span>
          </li>
        ))}
      </ul>
    ) : list.length === 1 ? (
      <Sentence segs={list[0]} />
    ) : null;
  return (
    <div className="kc-rich flex items-start gap-2.5">
      {m && <StatusPill code={Number(m[1])} reason={m[2]} />}
      {body && <div className="min-w-0 flex-1">{body}</div>}
    </div>
  );
}
