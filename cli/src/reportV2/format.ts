export type NumericInput = number | string | null | undefined;

export function escapeHtml(value: unknown): string {
  return String(value ?? '-').replace(/[&<>"']/g, (char) => {
    if (char === '&') return '&amp;';
    if (char === '<') return '&lt;';
    if (char === '>') return '&gt;';
    if (char === '"') return '&quot;';
    return '&#39;';
  });
}

export function finite(value: NumericInput): number | null {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function formatNumber(value: NumericInput, digits = 1): string {
  const number = finite(value);
  return number === null
    ? '-'
    : number.toLocaleString('en-US', { maximumFractionDigits: digits });
}

export function formatMib(value: NumericInput): string {
  return finite(value) === null ? '-' : `${formatNumber(value, 0)} MiB`;
}

export function formatTokensPerSecond(value: NumericInput): string {
  return finite(value) === null ? '-' : `${formatNumber(value, 2)} tokens/s`;
}

export function formatMilliseconds(value: NumericInput): string {
  const milliseconds = finite(value);
  if (milliseconds === null) return '-';
  return milliseconds >= 1000
    ? `${formatNumber(milliseconds / 1000, 2)} s`
    : `${formatNumber(milliseconds, 0)} ms`;
}

export function humanClass(value: unknown): string {
  return String(value || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

export function helpHtml(label: string, description: string): string {
  return '<span class="label-help"><span>' + escapeHtml(label) + '</span>'
    + '<button class="help" type="button" aria-label="'
    + escapeHtml(`${label}: ${description}`)
    + '" data-tip="' + escapeHtml(description) + '">?</button></span>';
}
