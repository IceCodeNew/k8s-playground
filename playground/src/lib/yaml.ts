// JSON の値を YAML の見た目にする (表示専用。kubectl apply -f に渡すマニフェストと同じ形で見せる)

const PLAIN = /^[A-Za-z0-9_./-][A-Za-z0-9_ ./:-]*$/;
const RESERVED = /^(true|false|null|yes|no|on|off|~|-?\d+(\.\d+)?)$/i;

function scalar(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  const s = String(v);
  if (s === '' || !PLAIN.test(s) || RESERVED.test(s) || s.endsWith(':') || s.includes(': ') || s.includes(' #')) return JSON.stringify(s);
  return s;
}

function emit(v: unknown, indent: string, out: string[], prefix: string) {
  if (Array.isArray(v)) {
    if (!v.length) {
      out.push(`${prefix}[]`);
      return;
    }
    if (prefix) out.push(prefix.trimEnd());
    for (const item of v) {
      if (item && typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length) {
        const entries = Object.entries(item as Record<string, unknown>);
        const [firstKey, firstVal] = entries[0];
        const sub: string[] = [];
        emitEntry(firstKey, firstVal, indent + '  ', sub);
        out.push(`${indent}- ${sub[0].trimStart()}`);
        out.push(...sub.slice(1));
        for (const [k, val] of entries.slice(1)) emitEntry(k, val, indent + '  ', out);
      } else {
        const sub: string[] = [];
        emit(item, indent + '  ', sub, '');
        out.push(`${indent}- ${sub[0].trimStart()}`);
        out.push(...sub.slice(1));
      }
    }
    return;
  }
  if (v && typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>);
    if (!entries.length) {
      out.push(`${prefix}{}`);
      return;
    }
    if (prefix) out.push(prefix.trimEnd());
    for (const [k, val] of entries) emitEntry(k, val, indent, out);
    return;
  }
  if (typeof v === 'string' && v.includes('\n')) {
    out.push(`${prefix}|`);
    for (const line of v.replace(/\n$/, '').split('\n')) out.push(`${indent}${line}`);
    return;
  }
  out.push(`${prefix}${scalar(v)}`);
}

function emitEntry(key: string, val: unknown, indent: string, out: string[]) {
  const k = scalar(key);
  if (val && typeof val === 'object' && (Array.isArray(val) ? val.length : Object.keys(val).length)) {
    out.push(`${indent}${k}:`);
    emit(val, Array.isArray(val) ? indent : indent + '  ', out, '');
  } else emit(val, indent + '  ', out, `${indent}${k}: `);
}

export function toYaml(value: unknown): string {
  const out: string[] = [];
  emit(value, '', out, '');
  return out.join('\n') + '\n';
}
