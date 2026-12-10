// ラベルセレクタ。画面でのハイライト (どの Pod が選ばれるかの下見) に使う。
// 本当に選ぶのは kube-apiserver / コントローラなので、実験では必ず実際のリクエストの結果を見せる。

export type Requirement = { key: string; op: '=' | '!=' | 'in' | 'notin' | 'exists' | '!'; values: string[] };

export type LabelSelector = {
  matchLabels?: Record<string, string>;
  matchExpressions?: Array<{ key: string; operator: string; values?: string[] }>;
};

/** "app=web,version in (v1,v2),!canary" を要件の列にする。読めなければ null (エラー文は API サーバーの応答を見せる) */
export function parseSelector(s: string): Requirement[] | null {
  const out: Requirement[] = [];
  const text = s.trim();
  if (!text) return out;
  // カンマで区切る。ただし ( ) の中のカンマは区切りではない
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of text) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  for (const raw of parts) {
    const p = raw.trim();
    if (!p) return null;
    let m: RegExpMatchArray | null;
    if ((m = p.match(/^!\s*([\w./-]+)$/))) out.push({ key: m[1], op: '!', values: [] });
    else if ((m = p.match(/^([\w./-]+)\s+(in|notin)\s+\(([^)]*)\)$/))) out.push({ key: m[1], op: m[2] as 'in' | 'notin', values: m[3].split(',').map((v) => v.trim()) });
    else if ((m = p.match(/^([\w./-]+)\s*(!=|==|=)\s*([\w.-]*)$/))) out.push({ key: m[1], op: m[2] === '!=' ? '!=' : '=', values: [m[3]] });
    else if ((m = p.match(/^([\w./-]+)$/))) out.push({ key: m[1], op: 'exists', values: [] });
    else return null;
  }
  return out;
}

export function matchesRequirements(labels: Record<string, string> | undefined, reqs: Requirement[]): boolean {
  const l = labels ?? {};
  return reqs.every((r) => {
    const has = r.key in l;
    switch (r.op) {
      case '=':
        return has && l[r.key] === r.values[0];
      case '!=':
        return !has || l[r.key] !== r.values[0];
      case 'in':
        return has && r.values.includes(l[r.key]);
      case 'notin':
        return !has || !r.values.includes(l[r.key]);
      case 'exists':
        return has;
      case '!':
        return !has;
    }
  });
}

type AnySelector = LabelSelector | Record<string, string>;

/** LabelSelector (matchLabels + matchExpressions) と Service の spec.selector (ラベルの map) を同じ形にする */
function normalize(sel: AnySelector): { matchLabels: Record<string, string>; exprs: NonNullable<LabelSelector['matchExpressions']> } {
  if ('matchLabels' in sel || 'matchExpressions' in sel) {
    // matchLabels / matchExpressions のキーを持つのは LabelSelector だけ (ラベルの map の値は文字列)
    const ls = sel as LabelSelector;
    return { matchLabels: ls.matchLabels ?? {}, exprs: ls.matchExpressions ?? [] };
  }
  return { matchLabels: sel as Record<string, string>, exprs: [] };
}

/**
 * LabelSelector (Deployment / ReplicaSet / PDB の matchLabels + matchExpressions) か、
 * Service の spec.selector (ただのラベルの map) にラベルが合うか。空のセレクタは何にも合わないものとして扱う
 */
export function matchesSelector(labels: Record<string, string> | undefined, sel: AnySelector | undefined): boolean {
  if (!sel) return false;
  const { matchLabels, exprs } = normalize(sel);
  if (!Object.keys(matchLabels).length && !exprs.length) return false;
  const reqs: Requirement[] = Object.entries(matchLabels).map(([key, v]) => ({ key, op: '=', values: [v] }));
  for (const e of exprs) {
    const op = e.operator === 'In' ? 'in' : e.operator === 'NotIn' ? 'notin' : e.operator === 'Exists' ? 'exists' : '!';
    reqs.push({ key: e.key, op, values: e.values ?? [] });
  }
  return matchesRequirements(labels, reqs);
}

/** セレクタを kubectl -l の書き方にする */
export function selectorText(sel: AnySelector | undefined): string {
  if (!sel) return '';
  const { matchLabels, exprs } = normalize(sel);
  const parts = Object.entries(matchLabels).map(([k, v]) => `${k}=${v}`);
  for (const e of exprs) {
    if (e.operator === 'Exists') parts.push(e.key);
    else if (e.operator === 'DoesNotExist') parts.push(`!${e.key}`);
    else parts.push(`${e.key} ${e.operator.toLowerCase()} (${(e.values ?? []).join(',')})`);
  }
  return parts.join(',');
}
